import type { WorkflowHistoryEvent } from './types.js';

/**
 * Raised when workflow code disagrees with durable history. Replay owns this
 * error; the Agent translates it into the public failure at its runtime
 * boundary, so this module depends on no SDK failure type.
 */
export class DeterminismError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeterminismError';
  }
}

const COMMAND_TYPES = new Set(['ActivityTaskScheduled', 'TimerStarted', 'ChildWorkflowExecutionStarted']);
const UPDATE_ACCEPTED = 'WorkflowUpdateAccepted';
const UPDATE_TERMINAL_TYPES = new Set(['WorkflowUpdateCompleted', 'WorkflowUpdateFailed']);
const WORKFLOW_STARTED = 'WorkflowExecutionStarted';
const RFC3339 = /^(\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})?$/;

/**
 * The millisecond-precision UTC instant, as epoch milliseconds, of a history
 * or task timestamp. Every SDK exposes the same instant for the same event, so
 * sub-millisecond digits are truncated and a timestamp without an offset is
 * UTC. Unparseable or absent values return undefined.
 */
export function logicalTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = RFC3339.exec(value.trim());
  if (!match) return undefined;
  const [, dateTime, fraction = '', zone = 'Z'] = match;
  const millis = Date.parse(`${dateTime.replace(/[t ]/, 'T')}.${fraction.slice(0, 3).padEnd(3, '0')}${zone.toUpperCase()}`);
  return Number.isNaN(millis) ? undefined : millis;
}

/**
 * Maps a command event's `task_id` to the task that issued the command: the
 * workflow task for body commands, or an update task. The Agent reads it from
 * each command task's payload before replay; a command missing from it belongs
 * to the body.
 */
export type CommandOwners = Readonly<Record<string, string>>;

/** One owner's ordered position over its command events. */
interface CommandCursor {
  readonly events: Array<{ event: WorkflowHistoryEvent; index: number }>;
  next: number;
  activities: number;
  timers: number;
  children: number;
}

function emptyCursor(): CommandCursor {
  return { events: [], next: 0, activities: 0, timers: 0, children: 0 };
}

/**
 * A workflow update at its durable-history position. An accepted update sits at
 * its `WorkflowUpdateAccepted` event and is completed or failed once history
 * records that terminal event for the same task; until then it is pending. A
 * legacy entry, a terminal event without an accepted event, sits at its
 * earliest owned command event, or at its terminal event when it owns none.
 */
export interface UpdateBoundary {
  readonly taskId: string;
  readonly name: string;
  readonly args: unknown[];
  readonly completed: boolean;
  readonly failed: boolean;
  /** History index of the boundary. */
  readonly index: number;
}

function updateBoundary(event: WorkflowHistoryEvent, index: number, completed: boolean, failed: boolean): UpdateBoundary {
  const name = event.attributes?.update_name ?? event.attributes?.name;
  const args = event.attributes?.args;
  return {
    taskId: event.task_id ?? '',
    name: typeof name === 'string' ? name : '',
    args: Array.isArray(args) ? args : [],
    completed,
    failed,
    index,
  };
}

/**
 * Task IDs of the command events that could belong to an update: those between
 * an accepted update event and its terminal event, or the end of history while
 * it is pending, and those before the terminal event of a legacy entry with no
 * accepted event. The Agent reads each one's owner before building a replay.
 */
export function ownershipCandidates(history: readonly WorkflowHistoryEvent[]): string[] {
  const acceptedAt = new Map<string, number>();
  const terminalAt = new Map<string, number>();
  history.forEach((event, index) => {
    if (!event.task_id) return;
    if (event.type === UPDATE_ACCEPTED && !acceptedAt.has(event.task_id)) acceptedAt.set(event.task_id, index);
    if (UPDATE_TERMINAL_TYPES.has(event.type) && !terminalAt.has(event.task_id)) terminalAt.set(event.task_id, index);
  });
  const inWindow = (index: number): boolean => {
    for (const [taskId, terminal] of terminalAt) {
      const start = acceptedAt.get(taskId) ?? -1;
      if (index > start && index < terminal) return true;
    }
    for (const [taskId, start] of acceptedAt) {
      if (!terminalAt.has(taskId) && index > start) return true;
    }
    return false;
  };
  const candidates = new Set<string>();
  history.forEach((event, index) => {
    if (COMMAND_TYPES.has(event.type) && event.task_id && inWindow(index)) candidates.add(event.task_id);
  });
  return [...candidates];
}

export class WorkflowReplay {
  /** Body-owned command events in history order; the body must consume them in this order. */
  private readonly body: CommandCursor = emptyCursor();
  /** Command events each update task owns, in history order. */
  private readonly owned = new Map<string, CommandCursor>();
  private readonly signals: WorkflowHistoryEvent[];
  /** Update boundaries in history order; they apply in this order. */
  private readonly updates: UpdateBoundary[] = [];
  private updateCursor = 0;
  private readonly cancellation: WorkflowHistoryEvent | undefined;
  private readonly cancellationIndex: number;
  /** The executing update task, or undefined while the body runs. */
  private owner: string | undefined;
  private ownerLive = false;
  /** The first determinism error raised; a caught one still fails the task. */
  determinismError: DeterminismError | undefined;

  /**
   * The workflow's logical time in epoch milliseconds. It starts at the
   * workflow start event and moves forward only to the times of history events
   * the replay consumes, so every replay of the same history observes the same
   * values.
   */
  private clock: number | undefined;

  /**
   * Builds replay state from history and the command owners the Agent read.
   * `startedAt` is the source workflow task's `created_at`, the logical clock's
   * start when history has no `WorkflowExecutionStarted` event.
   */
  constructor(history: WorkflowHistoryEvent[], owners: CommandOwners = {}, startedAt?: string) {
    const updateTasks = new Set(
      history
        .filter((event) => event.task_id && (event.type === UPDATE_ACCEPTED || UPDATE_TERMINAL_TYPES.has(event.type)))
        .map((event) => event.task_id as string),
    );
    history.forEach((event, index) => {
      if (!COMMAND_TYPES.has(event.type)) return;
      const owner = event.task_id ? owners[event.task_id] : undefined;
      if (owner && updateTasks.has(owner)) {
        let cursor = this.owned.get(owner);
        if (!cursor) {
          cursor = emptyCursor();
          this.owned.set(owner, cursor);
        }
        cursor.events.push({ event, index });
        return;
      }
      this.body.events.push({ event, index });
    });
    this.signals = history.filter((event) => event.type === 'WorkflowSignaled');
    const taskIds = (type: string) => new Set(history.filter((event) => event.task_id && event.type === type).map((event) => event.task_id as string));
    const completed = taskIds('WorkflowUpdateCompleted');
    const failed = taskIds('WorkflowUpdateFailed');
    const accepted = taskIds(UPDATE_ACCEPTED);
    history.forEach((event, index) => {
      if (event.type === UPDATE_ACCEPTED) {
        const taskId = event.task_id ?? '';
        this.updates.push(updateBoundary(event, index, completed.has(taskId), failed.has(taskId)));
      } else if (UPDATE_TERMINAL_TYPES.has(event.type) && !(event.task_id && accepted.has(event.task_id))) {
        // Older runtimes did not always record the accepted event. Such a
        // legacy entry sits at its earliest owned command, so its handler
        // replays through the commands it issued, or else at its terminal event.
        const owned = event.task_id ? this.owned.get(event.task_id)?.events[0] : undefined;
        const position = owned && owned.index < index ? owned.index : index;
        const isCompleted = event.type === 'WorkflowUpdateCompleted';
        this.updates.push(updateBoundary(event, position, isCompleted, !isCompleted));
      }
    });
    // Array.prototype.sort is stable, so entries at equal positions keep history order.
    this.updates.sort((left, right) => left.index - right.index);
    this.cancellationIndex = history.findIndex((event) => event.type === 'WorkflowCancellationRequested');
    this.cancellation = history[this.cancellationIndex];
    this.history = history;
    const start = history.find((event) => event.type === WORKFLOW_STARTED);
    this.clock = start ? logicalTime(start.created_at) : logicalTime(startedAt);
  }

  /**
   * The logical time in UTC milliseconds as a new `Date`, or undefined without
   * a start time. Wall time, live task state and history events the replay has
   * not consumed never change it.
   */
  now(): Date | undefined {
    return this.clock === undefined ? undefined : new Date(this.clock);
  }

  /** Moves the clock to the fire time when the workflow resolves a fired timer. */
  observeTimerFired(timerStarted: WorkflowHistoryEvent): void {
    this.advance(this.timerFiredIndex(timerStarted));
  }

  /** Moves the clock forward to the time of the history event at index; never backwards. */
  private advance(index: number): void {
    if (index < 0) return;
    const value = logicalTime(this.history[index]?.created_at);
    if (value !== undefined && (this.clock === undefined || value > this.clock)) this.clock = value;
  }

  private readonly history: WorkflowHistoryEvent[];

  nextActivity(activityType: string): WorkflowHistoryEvent | undefined {
    const cursor = this.current();
    const event = this.nextCommand('ActivityTaskScheduled');
    if (event && event.attributes?.activity_type !== activityType) {
      throw this.fail(`activity command changed at index ${cursor.activities + 1}: history=${String(event.attributes?.activity_type)} replay=${activityType}`);
    }
    if (event) {
      this.advance(cursor.events[cursor.next].index);
      cursor.activities += 1;
      cursor.next += 1;
    }
    return event;
  }

  nextTimer(durationMs?: number): WorkflowHistoryEvent | undefined {
    const cursor = this.current();
    const event = this.nextCommand('TimerStarted');
    const historyDuration = event?.attributes?.duration_ms;
    if (event && typeof durationMs === 'number' && typeof historyDuration === 'number' && Math.round(durationMs) !== historyDuration) {
      throw this.fail(`timer command changed at index ${cursor.timers + 1}: history=${historyDuration} replay=${Math.round(durationMs)}`);
    }
    if (event) {
      this.advance(cursor.events[cursor.next].index);
      cursor.timers += 1;
      cursor.next += 1;
    }
    return event;
  }

  nextChild(workflowType: string): WorkflowHistoryEvent | undefined {
    const cursor = this.current();
    const event = this.nextCommand('ChildWorkflowExecutionStarted');
    if (event && event.attributes?.workflow_type !== workflowType) {
      throw this.fail(`child workflow command changed at index ${cursor.children + 1}: history=${String(event.attributes?.workflow_type)} replay=${workflowType}`);
    }
    if (event) {
      this.advance(cursor.events[cursor.next].index);
      cursor.children += 1;
      cursor.next += 1;
    }
    return event;
  }

  /**
   * Makes the update task the executing owner until the returned function
   * restores the previous one. A live owner schedules new commands once its
   * recorded ones are consumed; a replayed owner already finished, so a further
   * command is a determinism error.
   */
  enterOwner(taskId: string, live: boolean): () => void {
    const previous = this.owner;
    const previousLive = this.ownerLive;
    this.owner = taskId;
    this.ownerLive = live;
    return () => {
      this.owner = previous;
      this.ownerLive = previousLive;
    };
  }

  /**
   * The completion check's leftover test: a body-owned command event left
   * unconsumed when the workflow completes, continues as new or, in query
   * replay, returns, is a recorded determinism error.
   */
  checkBodyConsumed(): void {
    this.checkConsumed(this.body, 'workflow');
  }

  /** Fails a replayed update handler that returned or raised with its own command events left unconsumed. */
  checkOwnerConsumed(taskId: string): void {
    const cursor = this.owned.get(taskId);
    if (cursor) this.checkConsumed(cursor, `update ${taskId} handler`);
  }

  private checkConsumed(cursor: CommandCursor, who: string): void {
    const left = cursor.events[cursor.next];
    if (left) {
      throw this.fail(`${who} finished before replaying recorded command at history index ${left.index}: history=${left.event.type}`);
    }
  }

  private current(): CommandCursor {
    if (this.owner === undefined) return this.body;
    let cursor = this.owned.get(this.owner);
    if (!cursor) {
      cursor = emptyCursor();
      this.owned.set(this.owner, cursor);
    }
    return cursor;
  }

  /**
   * The executing owner's earliest unconsumed command event, without consuming
   * it. Undefined when none remains (the command is new). A different kind is a
   * determinism error, covering reordering and a kind whose events ran out while
   * others remain. A replayed update handler with no recorded command left has
   * already finished, so a further command is a determinism error.
   */
  private nextCommand(kind: string): WorkflowHistoryEvent | undefined {
    const cursor = this.current();
    const next = cursor.events[cursor.next];
    if (!next) {
      if (this.owner !== undefined && !this.ownerLive) {
        throw this.fail(`update ${this.owner} handler issued ${kind} after its recorded commands`);
      }
      return undefined;
    }
    if (next.event.type !== kind) {
      throw this.fail(`command changed at history index ${next.index}: history=${next.event.type} replay=${kind}`);
    }
    return next.event;
  }

  private fail(message: string): DeterminismError {
    const error = new DeterminismError(message);
    this.determinismError ??= error;
    return error;
  }

  isTimerFired(timerStarted: WorkflowHistoryEvent): boolean {
    return this.history.some((event) => (
      event.type === 'TimerFired'
      && event.task_id != null
      && event.task_id === timerStarted.task_id
    ));
  }

  isActivityCanceled(activityScheduled: WorkflowHistoryEvent): boolean {
    return this.history.some((event) => (
      event.type === 'ActivityTaskCanceled'
      && event.task_id != null
      && event.task_id === activityScheduled.task_id
    ));
  }

  hasActivityRetryScheduled(activityScheduled: WorkflowHistoryEvent): boolean {
    return this.history.some((event) => (
      event.type === 'ActivityTaskRetryScheduled'
      && event.attributes?.previous_task === activityScheduled.task_id
    ));
  }

  activityCancellationReason(activityScheduled: WorkflowHistoryEvent): string {
    const event = this.history.find((historyEvent) => (
      historyEvent.type === 'ActivityTaskCanceled'
      && historyEvent.task_id != null
      && historyEvent.task_id === activityScheduled.task_id
    ));
    const reason = event?.attributes?.reason;
    return typeof reason === 'string' && reason ? reason : 'activity cancellation requested';
  }

  /** Recorded arguments of every signal with this name, in history order. */
  signalArgs(name: string): unknown[][] {
    return this.signals
      .filter((event) => event.attributes?.signal_name === name)
      .map((event) => (Array.isArray(event.attributes?.args) ? event.attributes.args : []));
  }

  /**
   * The next update boundary when it precedes the earliest unconsumed
   * body-owned command event, or when none remains; undefined otherwise. A
   * non-negative `limit` also requires the boundary to precede that history
   * index: a fired timer applies the boundaries recorded before its
   * `TimerFired` event this way before the clock moves to the fire time. The
   * caller consumes the boundary with `consumeUpdate` before running its
   * handler.
   */
  nextUpdateBefore(limit = -1): UpdateBoundary | undefined {
    const update = this.updates[this.updateCursor];
    if (!update) return undefined;
    const command = this.body.events[this.body.next];
    if (command && update.index > command.index) return undefined;
    if (limit >= 0 && update.index >= limit) return undefined;
    return update;
  }

  /**
   * Consumes the next update boundary and moves the clock to its time. Returns
   * false, consuming nothing, when `taskId` does not name that boundary.
   */
  consumeUpdate(taskId: string): boolean {
    const update = this.updates[this.updateCursor];
    if (!update || update.taskId !== taskId) return false;
    this.advance(update.index);
    this.updateCursor += 1;
    return true;
  }

  /**
   * Records the determinism error for a completed update reached at a strict
   * point before workflow code registered its handler.
   */
  missingUpdateHandler(update: UpdateBoundary): DeterminismError {
    return this.fail(`update ${update.name} was accepted before its handler was registered during replay`);
  }

  /** Whether an update handler is the executing owner; boundaries apply only from the body. */
  handlerActive(): boolean {
    return this.owner !== undefined;
  }

  /** History index of the `TimerFired` event for a recorded `TimerStarted`, or -1 when none is recorded. */
  timerFiredIndex(timerStarted: WorkflowHistoryEvent): number {
    return this.history.findIndex((event) => (
      event.type === 'TimerFired'
      && event.task_id != null
      && event.task_id === timerStarted.task_id
    ));
  }

  isCancellationRequested(): boolean {
    if (this.cancellationIndex < 0) return false;
    // A completed owner cannot observe a request made after it returned.
    if (this.owner !== undefined && !this.ownerLive) {
      const terminal = this.history.findIndex((event) => event.task_id === this.owner && UPDATE_TERMINAL_TYPES.has(event.type));
      if (terminal >= 0 && terminal < this.cancellationIndex) return false;
    }
    const cursor = this.current();
    const next = cursor.events[cursor.next];
    // An update applied before the request replays first, so its handler and
    // the code after it see the state the request originally found.
    const update = this.updates[this.updateCursor];
    if (update && update.index < this.cancellationIndex) return false;
    // Never skip a recorded command to enter cancellation cleanup. In particular,
    // post-cancellation cleanup commands must not hide an already-visible request.
    const observed = next === undefined || next.index > this.cancellationIndex;
    // Observing the request moves the clock to its time.
    if (observed) this.advance(this.cancellationIndex);
    return observed;
  }

  cancellationReason(): string {
    const reason = this.cancellation?.attributes?.reason;
    return typeof reason === 'string' && reason ? reason : 'workflow cancellation requested';
  }
}
