/**
 * Protocol between the scheduler and one target worker. Every message is
 * JSON-serializable so the same shapes work over a child-process IPC channel
 * and in-process (see `run/unit-runner.ts`). Two things deliberately never
 * cross: `ResolvedTarget`, which may hold a live engine handle, and test
 * functions. Work units therefore carry `TestIdentity` and the worker pairs
 * each identity with a locally resolved test function.
 */

import type { ResolvedTestOptions } from '../../collect/select.ts';
import type { SkipInfo, TestIdentity } from '../records.ts';
import type { CliOverrides, PortAssignments, ResolvedTarget } from '../../config/project.ts';
import type { AiTraceSnapshot } from '@e2e-dev/core/lib/internal/ai-trace';
import type { DebugSnapshot } from '@e2e-dev/core/lib/internal/debug';
import type { SerializedError } from '@e2e-dev/core/lib/internal/errors';
import type { AttemptRecord, ResultRecord, RunError, SerialAttemptRecord, SerialGroupRecord, SerialMemberRecord, WireResultRecord } from '../records.ts';
import type { SerialAttemptStart } from '../serial.ts';
import type { McpToolResult } from '../../session-tools/tools.ts';
import type { SessionGateway } from '../../session-tools/surface.ts';
import type { HeldTestOpening, HeldTestToolDetail } from '../step-attachment-wire.ts';
import type { StepHold } from '../step-hold.ts';
import type { StepProgress } from '../records.ts';
import type { HostAllocation, HostAvailability } from '@e2e-dev/core/lib/run/reservations';
import type { ServiceReply, ServiceWire } from '../services.ts';

/** One runnable pair on the wire; the worker resolves the test function. */
export interface WirePair {
  readonly test: TestIdentity;
  /** The configured agent this pair runs as; one test may appear once per agent. */
  readonly agent: string;
  /** Which run of the test this is under `--repeat-each`, 0 for the first; one test may appear once per repeat. */
  readonly repeat: number;
  readonly options: ResolvedTestOptions;
}

/**
 * Bootstrap payload for a child-process worker. Transport-private: the
 * scheduler never builds one, because run-wide settings are closed over by the
 * spawn factory rather than sent as a message.
 */
export interface WorkerBootstrapMessage {
  readonly type: 'bootstrap';
  readonly bootstrap: WorkerBootstrap;
}

/** Everything a child-process worker can receive. */
export type ChildProcessInbound = WorkerBootstrapMessage | ServiceReplyMessage | MainToWorker
  | { readonly type: 'host-ready'; readonly id: number; readonly held: HostAvailability };

/** Everything a child-process worker can send. */
export type ChildProcessOutbound = ServiceCallMessage | WorkerToMain
  | { readonly type: 'reserve-host'; readonly id: number; readonly engine: string; readonly target: string }
  | { readonly type: 'commit-host'; readonly id: number; readonly allocation: HostAllocation | 'abandoned' }
  | { readonly type: 'release-host'; readonly id: number };

export interface WorkerBootstrap {
  readonly configPath: string;
  readonly projectRoot: string;
  readonly configDigest: string;
  /**
   * The runner's project config overrides. A worker re-resolves the project
   * config from the same file, so without these it would silently disagree
   * with the runner about anything a flag changed, `--retries` among them.
   * The config digest covers only the file, so the mismatch check cannot
   * catch it. Runner-only flags such as `--reporter` never cross.
   */
  readonly cli: CliOverrides;
  /**
   * The free ports the runner assigned to app URLs declared with port 0, by
   * target name. Chosen once in the runner and outside the digest, so a
   * worker must be told them to resolve the same URLs.
   */
  readonly ports: PortAssignments;
  readonly targetName: string;
  /** This worker's slot among the target's workers, which names it in its engine's notices. */
  readonly workerSlot: number;
  /**
   * This worker's entry of what the target's engine prepared
   * (`EngineProvisionResult.resources`), handed to `Engine.start` as it is;
   * absent when the engine prepared none.
   */
  readonly resource?: unknown;
  readonly runId: string;
  readonly artifactsRoot: string;
  /** See `TargetExecutorOptions.rerunDir`. */
  readonly rerunDir: string | undefined;
  readonly headed: boolean;
  readonly sessionsRoot: string;
  /** Per-run AES key; transferred only over this channel, never disk or env. */
  readonly sessionKeyBase64: string;
  /** Whether the worker should collect `--debug` phase timings. */
  readonly debug: boolean;
  /** Whether the worker should record model calls for `--ai-trace`. */
  readonly aiTrace: boolean;
  /** Whether each top-level step waits for the runner's `step-release` (`e2e run --step`). */
  readonly holdSteps: boolean;
  /** Serialized service values from the runner for the `services` fixture. */
  readonly services: ServiceWire;
}

export interface RunUnitMessage {
  readonly type: 'run-unit';
  readonly unitId: string;
  readonly kind: 'setup' | 'file';
  readonly file: string;
  readonly absolutePath: string;
  readonly pairs: readonly WirePair[];
  /** Set when the unit is one of several its file was cut into; see `WorkUnit.split`. */
  readonly split?: true;
  /**
   * Set when the run has a `--max-failures` limit. Only the runner counts
   * failures toward it, so after each result that counts the worker starts
   * no further test until the runner answers: `continue` while the run is
   * below the limit, `interrupt` once a failure reached it. One round-trip
   * per failure: with several workers, two failures can land faster than any
   * count the runner could send ahead.
   */
  readonly answersFailures?: true;
}

export interface InterruptMessage {
  readonly type: 'interrupt';
  /**
   * What the pairs the worker has not started yet are skipped as, when the
   * interrupt has a reason of its own (the run's failure limit); absent for a
   * plain interrupt.
   */
  readonly skip?: SkipInfo;
}

export interface ShutdownMessage {
  readonly type: 'shutdown';
  /** Permission to retain run-owned resources for a replacement. Missing means final cleanup. */
  readonly preserveResources?: true;
}

/**
 * A forced interrupt: dispose the engine now, beside whatever the running
 * unit is still doing, and exit. The runner kills the worker once the cleanup
 * budget is spent, so the engine gets exactly one bounded chance to let go.
 */
export interface TerminateMessage {
  readonly type: 'terminate';
}

/**
 * Asks the worker to answer with `pong` from its event loop. The scheduler
 * sends it only once an attempt is past its test timeout, to tell a worker
 * still tearing the attempt down from one whose event loop is blocked.
 */
export interface PingMessage {
  readonly type: 'ping';
}

/**
 * The runner counted a failure the worker reported, and the run is still
 * below its failure limit. Handled at once, like `ping`; see
 * `RunUnitMessage.answersFailures`.
 */
export interface ContinueMessage {
  readonly type: 'continue';
}

/** The held step or pause `holdId` names may continue; with `error`, the pause fails. Handled at once, like `ping`; an id the worker no longer holds is ignored. */
export interface StepReleaseMessage {
  readonly type: 'step-release';
  readonly holdId: string;
  readonly error?: SerializedError;
}

/**
 * A request to read the screen or app log at the held step or pause named by
 * `holdId`. The worker handles it right away, like `step-release`, then sends
 * a `screen-reply` or `logs-reply`.
 */
export type HoldRequestMessage = {
  readonly type: 'screen-request' | 'logs-request';
  readonly holdId: string;
  readonly requestId: string;
};

/**
 * Requests for a held test attachment. The attach request names a hold.
 * Later requests use the ID of the attach request.
 */
export type StepAttachmentRequest =
  | {
      readonly kind: 'attach';
      readonly holdId: string;
      readonly attachId: string;
      readonly sessionId: string;
      readonly gateway: SessionGateway;
    }
  | { readonly kind: 'detail'; readonly attachmentId: string; readonly name: string }
  | {
      readonly kind: 'call';
      readonly attachmentId: string;
      readonly name: string;
      readonly args: Record<string, unknown>;
    }
  | { readonly kind: 'detach'; readonly attachmentId: string };

type StepAttachmentRequestMessage = {
  readonly type: 'step-attachment-request';
  readonly requestId: string;
  readonly request: StepAttachmentRequest;
};

type StepAttachmentCancelMessage = {
  readonly type: 'step-attachment-cancel';
  readonly requestId: string;
};

/** Reply to a `service-call` message. */
type ServiceReplyMessage = {
  readonly type: 'service-reply';
  readonly requestId: string;
  readonly reply: ServiceReply;
};

export type MainToWorker =
  | RunUnitMessage
  | InterruptMessage
  | ShutdownMessage
  | TerminateMessage
  | PingMessage
  | StepReleaseMessage
  | HoldRequestMessage
  | StepAttachmentRequestMessage
  | StepAttachmentCancelMessage
  | ContinueMessage;

export interface ReadyMessage {
  readonly type: 'ready';
}

/** One pair about to execute, as reporters see it. */
export interface PairStart {
  readonly testId: string;
  /** The configured agent the pair runs as; with the test id and the repeat, the pair's identity. */
  readonly agent: string;
  /** Which run of the test this is under `--repeat-each`, 0 for the first. */
  readonly repeat: number;
  /** Joined title path, so reporters need no side lookup by test ID. */
  readonly title: string;
  /** Project-root-relative test file. */
  readonly file: string;
  /**
   * The pair's serial group, when it belongs to one. A serial unit announces
   * its members one at a time and the previous member has finished executing
   * when the next starts, though every member's result arrives together once
   * the group completes.
   */
  readonly serialId: string | undefined;
}

export interface PairStartMessage extends PairStart {
  readonly type: 'pair-start';
}

/** Live step progress of the running attempt; plain data, fire-and-forget. */
export interface ProgressMessage {
  readonly type: 'progress';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly progress: StepProgress;
}

/**
 * Text a test wrote to the worker's stdout or stderr (`console.log` and
 * friends). The worker's streams are the runner's terminal, where a stray
 * line would land inside the live window, so the worker captures them and
 * the reporter prints each line above it, attributed to `pair` when one is
 * executing.
 */
export interface OutputMessage {
  readonly type: 'output';
  readonly pair: { readonly testId: string; readonly agent: string; readonly repeat: number } | undefined;
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
}

/**
 * One line of the engine's progress or a test's. Fire-and-forget like
 * `progress`: a line the worker sends after its channel closed is lost.
 */
export interface NoticeMessage {
  readonly type: 'notice';
  readonly message: string;
  /** About the target rather than this worker: the runner prints it once, however many of the target's workers send it. */
  readonly perTarget?: true;
}

/**
 * An attempt's test timeout started: its `beforeEach` hooks and body run
 * now. The worker enforces the timeout with its own timers, which a body
 * that blocks the event loop never lets fire, so the scheduler keeps the
 * deadline too; see `SchedulerWorker.watch`.
 */
export interface AttemptDeadlineMessage {
  readonly type: 'attempt-deadline';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  /** The attempt's index among the pair's attempts. */
  readonly attempt: number;
  /** The attempt's record id and start, which a watchdog kill reports it with. */
  readonly attemptId: string;
  readonly startedAt: string;
  /** The test's resolved `timeout`, or what `test.setTimeout` changed it to. */
  readonly timeoutMs: number;
  /**
   * What is left of it, when the test clock runs again after `e2e run --step`
   * held a step or `test.setTimeout` moved it; absent when the attempt
   * starts, with all of it left.
   */
  readonly remainingMs?: number;
  /** How long past the timeout the worker may go without answering a `ping`: the cleanup budget. */
  readonly graceMs: number;
}

/** The attempt the last `attempt-deadline` announced has ended, verdict and cleanup included. */
export interface AttemptEndMessage {
  readonly type: 'attempt-end';
}

/** The answer to `ping`. */
export interface PongMessage {
  readonly type: 'pong';
}

/** A step waits for `step-release` before it runs (`e2e run --step`), or a paused test waits for it to resume. */
export interface StepHoldMessage {
  readonly type: 'step-hold';
  readonly holdId: string;
  readonly attemptId: string;
  readonly step: StepHold;
  /** Labels to quote in attachment errors, redacted in the worker. */
  readonly attachmentLabels: Pick<StepHold, 'title' | 'target'>;
}

/**
 * The reply to `screen-request`. The `screen` field is absent if it couldn't
 * be read or the wait had ended.
 */
export interface ScreenReplyMessage {
  readonly type: 'screen-reply';
  readonly requestId: string;
  readonly screen?: string;
}

/** The reply to `logs-request`. The logs are absent if the wait has ended. */
type LogsReplyMessage = {
  readonly type: 'logs-reply';
  readonly requestId: string;
  readonly logs?: readonly string[];
};

/**
 * Replies to attachment requests. The worker redacts each result with the
 * attempt's secret ledger before sending it.
 */
export type StepAttachmentResponse =
  | { readonly kind: 'attach'; readonly opening: HeldTestOpening }
  | ({ readonly kind: 'detail' } & HeldTestToolDetail)
  | { readonly kind: 'call'; readonly tool: string; readonly result: McpToolResult; readonly errorCode: string | undefined; readonly errorCategory?: SerializedError['category'] | undefined }
  | { readonly kind: 'detach'; readonly recording?: string }
  | { readonly kind: 'error'; readonly error: Pick<SerializedError, 'category' | 'code' | 'message'> };

type StepAttachmentReplyMessage = {
  readonly type: 'step-attachment-reply';
  readonly requestId: string;
  readonly response: StepAttachmentResponse;
};

/**
 * Request from a test to call a service function. The runner runs the real
 * function and replies with a `service-reply`. Service calls don't have a
 * timeout because the test's deadline covers them.
 */
type ServiceCallMessage = {
  readonly type: 'service-call';
  readonly requestId: string;
  /** The function's index in `ServiceWire.functions`. */
  readonly call: number;
  /** The arguments, serialized in base64. */
  readonly args: string;
};

/** The hold `holdId` names ended without a release: its step was abandoned, or its attempt ended. */
export interface StepCancelMessage {
  readonly type: 'step-cancel';
  readonly holdId: string;
}

export interface ResultMessage {
  readonly type: 'result';
  readonly result: WireResultRecord;
}

export interface SerialGroupMessage {
  readonly type: 'serial-group';
  readonly group: SerialGroupRecord;
}

/**
 * An attempt of an ordinary or setup pair begins, its realm and `beforeAll`
 * hooks included. With `attempt`, it tells a crash during an attempt from
 * one between attempts (an `afterAll` after the last one): only the first
 * is charged a new attempt, with this index.
 */
export interface AttemptStartMessage {
  readonly type: 'attempt-start';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly index: number;
}

/**
 * One finished attempt of an ordinary or setup pair. A pair's result waits
 * for its last attempt, so each attempt also goes out as it ends: a worker
 * that dies during a retry must not take the attempts before it along. The
 * result still carries every attempt; the scheduler keeps these only until
 * it arrives.
 */
export interface AttemptMessage {
  readonly type: 'attempt';
  readonly testId: string;
  readonly agent: string;
  readonly repeat: number;
  readonly attempt: AttemptRecord;
}

/** One member that finished in the serial group attempt running now; see `AttemptMessage`. */
export interface SerialMemberMessage {
  readonly type: 'serial-member';
  /** The group's report id (`SerialGroupRecord.id`). */
  readonly groupId: string;
  readonly attempt: SerialAttemptStart;
  readonly member: SerialMemberRecord;
}

/** One finished serial group attempt; see `AttemptMessage`. */
export interface SerialAttemptMessage {
  readonly type: 'serial-attempt';
  /** The group's report id (`SerialGroupRecord.id`). */
  readonly groupId: string;
  readonly attempt: SerialAttemptRecord;
}

export interface UnitDoneMessage {
  readonly type: 'unit-done';
  readonly unitId: string;
  readonly runErrors: readonly RunError[];
  /** Phase timings drained from this worker since the previous unit. */
  readonly debug?: DebugSnapshot;
  /** Model calls drained from this worker since the previous unit. */
  readonly aiTrace?: AiTraceSnapshot;
}

/** A failed worker fixture must reach the runner even if the worker never finishes the next teardown. */
export interface CleanupErrorMessage {
  readonly type: 'cleanup-error';
  readonly runError: RunError;
}

/**
 * The worker's last word before it exits: engine disposal happens after the
 * final unit drained its errors, so its outcome rides here.
 */
export interface ShutdownDoneMessage {
  readonly type: 'shutdown-done';
  readonly runErrors: readonly RunError[];
  /** Phase timings drained from this worker since the last unit. */
  readonly debug?: DebugSnapshot;
  /** Model calls drained from this worker since the last unit, open ones included. */
  readonly aiTrace?: AiTraceSnapshot;
}

export interface FatalMessage {
  readonly type: 'fatal';
  readonly error: SerializedError;
}

/**
 * The worker met a run-level configuration failure (an unusable model on
 * the first `agent` acquisition) and asks the run to stop. The worker stays
 * alive to finish reporting its unit as interrupted.
 */
export interface RunAbortMessage {
  readonly type: 'run-abort';
  readonly error: SerializedError;
}

export type WorkerToMain =
  | ReadyMessage
  | PairStartMessage
  | ProgressMessage
  | AttemptDeadlineMessage
  | AttemptEndMessage
  | PongMessage
  | StepHoldMessage
  | StepCancelMessage
  | ScreenReplyMessage
  | LogsReplyMessage
  | StepAttachmentReplyMessage
  | OutputMessage
  | NoticeMessage
  | ResultMessage
  | SerialGroupMessage
  | AttemptStartMessage
  | AttemptMessage
  | SerialMemberMessage
  | SerialAttemptMessage
  | UnitDoneMessage
  | CleanupErrorMessage
  | ShutdownDoneMessage
  | FatalMessage
  | RunAbortMessage;

/** Reattaches the scheduler's resolved target to a wire result. */
export function decodeResult(wire: WireResultRecord, target: ResolvedTarget): ResultRecord {
  return { ...wire, target };
}
