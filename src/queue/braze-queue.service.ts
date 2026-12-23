import { randomUUID } from 'crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Job, JobsOptions, Queue } from 'bullmq';
import { BrazeService } from '../braze.service';
import {
  BRAZE_ORDER_PLACED_EVENT,
  BrazeCampaignTrigger,
  BrazeCanvasTrigger,
  BrazeEcommerceOrder,
  BrazeEvent,
  BrazePurchase,
  BrazeTrackPayload,
  BrazeUserAttributes,
} from '../braze.interfaces';
import {
  BRAZE_QUEUE,
  BRAZE_QUEUE_OPTIONS,
  DEFAULT_BRAZE_BATCH_OPTIONS,
  DEFAULT_BRAZE_JOB_OPTIONS,
} from './braze-queue.constants';
import {
  BrazeJobData,
  BrazeQueueableMethod,
  BrazeQueueModuleOptions,
} from './braze-queue.interfaces';

type Alias = { alias_name: string; alias_label: string };
type SendMessagePayload = Parameters<BrazeService['sendMessage']>[0];
type SendTransactionalPayload = Parameters<BrazeService['sendTransactional']>[1];

/** Batch jobs one flush may create; keeps a flush well inside its lock's TTL. */
const MAX_BATCHES_PER_FLUSH = 100;
/** The flush lock expires on its own if the process holding it dies mid-flush. */
const FLUSH_LOCK_TTL_MS = 30_000;
/**
 * The Redis commands the buffer uses. BullMQ's queue client is ioredis (newer
 * BullMQ wraps it in a proxy that passes these through), but its declared type
 * only lists the commands BullMQ itself needs.
 */
type BufferClient = {
  rpush(key: string, ...values: string[]): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  set(key: string, value: string, px: 'PX', ms: number, nx: 'NX'): Promise<'OK' | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
};

/** Delete the lock only if this process still holds it. */
const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0`;

function resolveBatching(batching: BrazeQueueModuleOptions['batching']) {
  if (batching === false) return null;
  const options = typeof batching === 'object' ? batching : {};
  const { enabled, maxSize, maxWaitMs } = DEFAULT_BRAZE_BATCH_OPTIONS;
  if (!(options.enabled ?? enabled)) return null;
  return {
    maxSize: Math.min(options.maxSize ?? maxSize, maxSize),
    maxWaitMs: options.maxWaitMs ?? maxWaitMs,
  };
}

/**
 * Durable, "fire-and-forget-but-guaranteed" counterpart of BrazeService.
 * Every method persists a job to Redis and returns immediately — the request
 * path never waits on Braze. A background worker (BrazeQueueProcessor) then
 * delivers the job with automatic retries, so nothing is lost across Braze
 * outages, deploys, or crashes (at-least-once delivery).
 *
 * The method surface mirrors BrazeService; each returns the enqueued BullMQ Job.
 *
 * With batching on (the default), /users/track calls skip their own job: they
 * go to a Redis buffer shared by every process on the queue, and a timer turns
 * that buffer into `track` jobs of up to 75 objects — one Braze request each.
 * Those calls resolve to undefined instead of a Job.
 */
@Injectable()
export class BrazeQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BrazeQueueService.name);
  private readonly defaultJobOptions: JobsOptions;
  private readonly batching: { maxSize: number; maxWaitMs: number } | null;
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;

  constructor(
    @InjectQueue(BRAZE_QUEUE) private readonly queue: Queue<BrazeJobData>,
    @Inject(BRAZE_QUEUE_OPTIONS) options: BrazeQueueModuleOptions,
  ) {
    this.defaultJobOptions = {
      ...DEFAULT_BRAZE_JOB_OPTIONS,
      ...options.defaultJobOptions,
    };
    this.batching = resolveBatching(options.batching);
  }

  onModuleInit() {
    if (!this.batching) return;
    this.timer = setInterval(() => {
      if (this.flushing) return; // this process's previous flush is still running
      this.flushing = this.flushBatches()
        .catch((error) =>
          this.logger.error(`Braze batch flush failed: ${(error as Error)?.message}`),
        )
        .finally(() => {
          this.flushing = undefined;
        });
    }, this.batching.maxWaitMs);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.flushing;
  }

  /** Escape hatch: the raw BullMQ queue (add bulk jobs, inspect counts, etc.). */
  get queueRef(): Queue<BrazeJobData> {
    return this.queue;
  }

  private enqueue(
    method: BrazeQueueableMethod,
    args: unknown[],
    jobOpts?: JobsOptions,
  ) {
    return this.queue.add(
      method,
      { method, args },
      { ...this.defaultJobOptions, ...jobOpts },
    );
  }

  private get bufferKey() {
    return `${this.queue.qualifiedName}:track-buffer`;
  }

  private async redis() {
    return (await this.queue.client) as unknown as BufferClient;
  }

  /**
   * Add a /users/track payload to the shared buffer. Calls given their own job
   * options (delay, priority...) are enqueued alone, since a shared batch
   * can't honour them.
   */
  private async enqueueTrack(
    method: BrazeQueueableMethod,
    args: unknown[],
    payload: BrazeTrackPayload,
    jobOpts?: JobsOptions,
  ): Promise<Job<BrazeJobData> | undefined> {
    if (!this.batching || jobOpts) return this.enqueue(method, args, jobOpts);
    // One buffer entry per object, so a batch of maxSize entries is one request.
    const items = [
      ...(payload.attributes ?? []).map((attributes) => JSON.stringify({ attributes })),
      ...(payload.events ?? []).map((events) => JSON.stringify({ events })),
    ];
    if (items.length) {
      await (await this.redis()).rpush(this.bufferKey, ...items);
    }
    return undefined;
  }

  /**
   * Move buffered objects into `track` jobs of up to `maxSize` objects. Runs on
   * a timer in every process; a Redis lock lets one process flush at a time,
   * so objects from all processes fill the same batches. A crash between
   * adding a job and trimming the buffer re-sends that one batch on the next
   * flush (at-least-once, like a retried job).
   */
  async flushBatches(): Promise<void> {
    if (!this.batching) return;
    const client = await this.redis();
    const lockKey = `${this.bufferKey}:lock`;
    const token = randomUUID();
    const locked = await client.set(lockKey, token, 'PX', FLUSH_LOCK_TTL_MS, 'NX');
    if (!locked) return; // another process is flushing

    try {
      for (let n = 0; n < MAX_BATCHES_PER_FLUSH; n++) {
        const raw = await client.lrange(this.bufferKey, 0, this.batching.maxSize - 1);
        if (!raw.length) return;
        const payload: BrazeTrackPayload = {};
        for (const { attributes, events } of raw.map((item) => JSON.parse(item))) {
          if (attributes) (payload.attributes ??= []).push(attributes);
          if (events) (payload.events ??= []).push(events);
        }
        await this.queue.add('track', { method: 'track', args: [payload] }, this.defaultJobOptions);
        // Producers only append, so trimming from the head drops exactly these.
        await client.ltrim(this.bufferKey, raw.length, -1);
      }
    } finally {
      await client.eval(RELEASE_LOCK, 1, lockKey, token);
    }
  }

  // ---- Users -----------------------------------------------------------

  trackUser(attributes: BrazeUserAttributes, jobOpts?: JobsOptions) {
    return this.enqueueTrack('trackUser', [attributes], { attributes: [attributes] }, jobOpts);
  }

  logEvent(event: BrazeEvent, jobOpts?: JobsOptions) {
    const timed = { ...event, time: event.time ?? new Date().toISOString() };
    return this.enqueueTrack('logEvent', [event], { events: [timed] }, jobOpts);
  }

  /**
   * Never batched: workspaces with legacy purchase ingestion off reject the
   * whole request, which would take the rest of a batch down with it.
   *
   * @deprecated Legacy purchase ingestion is disabled on newer Braze
   * workspaces — use {@link logOrderPlaced}.
   */
  logPurchase(purchase: BrazePurchase, jobOpts?: JobsOptions) {
    return this.enqueue('logPurchase', [purchase], jobOpts);
  }

  /** Durable `ecommerce.order_placed` — the supported way to record revenue. */
  logOrderPlaced(order: BrazeEcommerceOrder, jobOpts?: JobsOptions) {
    // The same event BrazeService.logOrderPlaced sends.
    const { external_id, user_alias, time, ...properties } = order;
    const event = {
      external_id,
      user_alias,
      name: BRAZE_ORDER_PLACED_EVENT,
      time: time ?? new Date().toISOString(),
      properties,
    };
    return this.enqueueTrack('logOrderPlaced', [order], { events: [event] }, jobOpts);
  }

  /** Batched unless it carries purchases (see {@link logPurchase}). */
  track(payload: BrazeTrackPayload, jobOpts?: JobsOptions) {
    if (payload.purchases?.length) return this.enqueue('track', [payload], jobOpts);
    return this.enqueueTrack('track', [payload], payload, jobOpts);
  }

  identifyAlias(externalId: string, alias: Alias, jobOpts?: JobsOptions) {
    return this.enqueue('identifyAlias', [externalId, alias], jobOpts);
  }

  createAlias(externalId: string, alias: Alias, jobOpts?: JobsOptions) {
    return this.enqueue('createAlias', [externalId, alias], jobOpts);
  }

  deleteUsers(externalIds: string[], jobOpts?: JobsOptions) {
    return this.enqueue('deleteUsers', [externalIds], jobOpts);
  }

  exportUsers(externalIds: string[], jobOpts?: JobsOptions) {
    return this.enqueue('exportUsers', [externalIds], jobOpts);
  }

  // ---- Messaging -------------------------------------------------------

  triggerCampaign(payload: BrazeCampaignTrigger, jobOpts?: JobsOptions) {
    return this.enqueue('triggerCampaign', [payload], jobOpts);
  }

  triggerCanvas(payload: BrazeCanvasTrigger, jobOpts?: JobsOptions) {
    return this.enqueue('triggerCanvas', [payload], jobOpts);
  }

  sendMessage(payload: SendMessagePayload, jobOpts?: JobsOptions) {
    return this.enqueue('sendMessage', [payload], jobOpts);
  }

  sendTransactional(
    campaignId: string,
    payload: SendTransactionalPayload,
    jobOpts?: JobsOptions,
  ) {
    return this.enqueue('sendTransactional', [campaignId, payload], jobOpts);
  }

  // ---- Subscriptions / compliance -------------------------------------

  setEmailSubscription(
    externalId: string,
    state: 'opted_in' | 'subscribed' | 'unsubscribed',
    jobOpts?: JobsOptions,
  ) {
    return this.enqueue('setEmailSubscription', [externalId, state], jobOpts);
  }

  setSubscriptionGroup(
    groupId: string,
    state: 'subscribed' | 'unsubscribed',
    externalIds: string[],
    jobOpts?: JobsOptions,
  ) {
    return this.enqueue(
      'setSubscriptionGroup',
      [groupId, state, externalIds],
      jobOpts,
    );
  }
}
