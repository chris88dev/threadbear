// Agents outside Threadbear, connected over MCP (experiments/outsideAgents.md;
// docs/protocol/outside.md, "Agents connected over MCP"): what they may see
// and write to on this runner, and the messages they send, which come through
// the backend as `outside` commands (sync.ts). The runner decides all of it
// here, whatever the backend let through: which threads and places are on
// offer, that a message is held as outside content (runner/outside.ts), and
// that nothing gets in with the experiment off.
import path from 'node:path';
import { connectedHeader, MCP_SOURCE, readAgentMessage, type AgentMessage } from './connected-agent.ts';
import { expandHome } from './config.ts';
import { experimentOn } from './experiments.ts';
import { isDirectory } from './fsutil.ts';
import { loginOk, poolAccounts } from './pools.ts';
import { ErrorCode, RpcError } from './protocol.ts';
import type { ProjectRecord } from './projects.ts';
import type { Runner } from './runner.ts';
import { carryOnCwd } from './runner/new-threads.ts';
import type { ThreadRecord } from './store.ts';

const OUTSIDE_AGENTS = 'outsideAgents';

export const OUTSIDE_AGENTS_OFF = 'Agents outside Threadbear are switched off here (the outsideAgents experiment), so nothing was sent.';
// One thread's reason for all of these (private, archived, gone), so an
// answer never says which.
export const NOT_OFFERED = "That thread isn't one agents outside Threadbear can reach.";
export const PLACE_NOT_OFFERED = "That isn't a folder or project a thread can be started in from outside Threadbear. List the places again.";
const HANDING_OVER = 'Threadbear is moving that thread to its new release. Send it again in a few minutes.';
export const NOT_ON_CLAUDE = "Threads there run on another provider than Claude, and one started from outside Threadbear has to run on Claude, so it wasn't started.";
const KEPT_FOR_USER = 'kept';

type Projects = { record(id: string): ProjectRecord | undefined; list(o: { archived: boolean }): { id: string; folders: string[] }[] };

export type OutsideAnswer = { threadId: string; result: { state: 'sent' | 'queued' | typeof KEPT_FOR_USER | 'started' } };

export class OutsideAgents {
  private readonly runner: Runner;
  private readonly projects: Projects;
  private readonly isPrivateFolder: (dir: string) => boolean;
  private readonly privateFolders: () => string[];
  // The record of a thread a runner before this one still has (handover.ts).
  private readonly elsewhere: (threadId: string) => ThreadRecord | undefined;

  constructor(o: { runner: Runner; projects: Projects; isPrivateFolder: (dir: string) => boolean; privateFolders: () => string[]; elsewhere?: (threadId: string) => ThreadRecord | undefined }) {
    this.runner = o.runner;
    this.projects = o.projects;
    this.isPrivateFolder = o.isPrivateFolder;
    this.privateFolders = o.privateFolders;
    this.elsewhere = o.elsewhere ?? (() => undefined);
  }

  on(): boolean {
    return experimentOn(this.runner.cfg.home, OUTSIDE_AGENTS);
  }

  /** A project with a private folder is private whole, as tasks have it (main.ts, isPrivateProject). */
  private projectOffered(id: string): ProjectRecord | undefined {
    const p = this.projects.record(id);
    return p && !p.archived && !p.folders.some((f) => this.isPrivateFolder(f)) ? p : undefined;
  }

  /**
   * Whether these agents may see a thread and write in it, and the folder a
   * new one beside it would start in: undefined for one in a private folder
   * (or that came from one), in a project with a private folder, archived, a
   * sample, or with the experiment off. The backend shows them only threads
   * this says yes to (sync.ts, the row's `offered`).
   */
  offered(rec: ThreadRecord): { folder: string } | undefined {
    if (!this.on() || rec.archivedAt || rec.sample || this.runner.isThreadPrivate(rec)) return undefined;
    if (rec.projects?.some((m) => this.projects.record(m.id)?.folders.some((f) => this.isPrivateFolder(f)))) return undefined;
    const folder = carryOnCwd(rec);
    return this.isPrivateFolder(folder) ? undefined : { folder };
  }

  /** The same for a thread by its id, one a runner before this one still has included. */
  offeredThread(threadId: string): { folder: string } | undefined {
    if (!this.on()) return undefined;
    const rec = this.runner.threads.get(threadId)?.rec ?? this.elsewhere(threadId);
    return rec && this.offered(rec);
  }

  /** What moves when any thread's offer may have, besides the thread itself. */
  key(): string {
    if (!this.on()) return 'off';
    const hidden = this.projects.list({ archived: true }).filter((p) => p.folders.some((f) => this.isPrivateFolder(f)));
    return JSON.stringify([this.privateFolders(), hidden.map((p) => p.id).sort()]);
  }

  /** An `outside` command, or a throw with what to tell the agent. */
  async take(threadId: string | undefined, args: unknown): Promise<OutsideAnswer> {
    if (!this.on()) throw new RpcError(ErrorCode.notAllowed, OUTSIDE_AGENTS_OFF);
    const m = readAgentMessage(args);
    return threadId ? this.send(threadId, m) : this.start(m);
  }

  private send(threadId: string, m: AgentMessage): OutsideAnswer {
    const st = this.runner.threads.get(threadId);
    // A runner finishing the thread's turn may be one from before these
    // messages, which would take this for an email's.
    if (!st && this.elsewhere(threadId)) throw new RpcError(ErrorCode.busy, HANDING_OVER);
    if (!st || st.rt.deleted || !this.offered(st.rec)) throw new RpcError(ErrorCode.notAllowed, NOT_OFFERED);
    const busy = Boolean(st.rt.turn) || st.rec.queue.length > 0;
    // Never the user's: held as it reaches the agent, and it waits for the
    // turn that's running rather than steering it. No ceiling: the hold is
    // the limit, on a thread below Auto too (it keeps its own mode).
    this.runner.send(threadId, words(m), [], { notOwner: true, outside: MCP_SOURCE, queue: true, ceiling: 'full' });
    return { threadId, result: { state: st.rec.provider !== 'claude' ? KEPT_FOR_USER : busy ? 'queued' : 'sent' } };
  }

  private async start(m: AgentMessage): Promise<OutsideAnswer> {
    const { thread } = await this.runner.createAfterModelProbe(() => this.newThread(m));
    return { threadId: thread.id, result: { state: 'started' } };
  }

  // Worked out again if the model lists had to load first, so what changed
  // meanwhile (the experiment, a folder marked private) counts.
  private newThread(m: AgentMessage): Parameters<Runner['create']>[0] {
    if (!this.on()) throw new RpcError(ErrorCode.notAllowed, OUTSIDE_AGENTS_OFF);
    const params: Parameters<Runner['create']>[0] & { cwd: string } = {
      text: words(m),
      ...(m.title ? { title: m.title } : {}),
      ...this.place(m),
      outside: MCP_SOURCE,
      startedBy: { kind: 'tool', label: m.agent.name },
      onlyProvider: 'claude',
      keepPick: true,
    };
    const accounts = this.runner.usableAccounts();
    const kept = this.runner.keptPool({ cwd: params.cwd });
    if (kept && !poolAccounts(kept, accounts).some((a) => a.provider === 'claude')) throw new RpcError(ErrorCode.badParams, NOT_ON_CLAUDE);
    // Its login is the folder's own pool's or the usual pick, when that's a
    // Claude one, else any Claude login that works here.
    const onClaude = (p: typeof params) => this.runner.draftRecord(p).account.provider === 'claude';
    if (onClaude(params)) return params;
    const claude = accounts.find((a) => a.provider === 'claude' && loginOk(a));
    const other = claude ? { ...params, accountId: claude.id } : undefined;
    if (other && onClaude(other)) return other;
    throw new RpcError(ErrorCode.badParams, NOT_ON_CLAUDE);
  }

  // The folder it starts in: only one a thread on offer is in already, or an
  // offered project's. Left out, the one new threads start in, if that isn't
  // private.
  private place(m: AgentMessage): { cwd: string; projectIds?: string[] } {
    const at = m.place;
    if (at && 'projectId' in at) {
      const p = this.projectOffered(at.projectId);
      if (!p) throw new RpcError(ErrorCode.notAllowed, PLACE_NOT_OFFERED);
      const cwd = p.folders.find((f) => isDirectory(f));
      return { ...(cwd ? { cwd } : this.usual()), projectIds: [p.id] };
    }
    if (!at) return this.usual();
    const cwd = path.resolve(at.folder);
    if (!isDirectory(cwd) || ![...this.runner.threads.values()].some((st) => !st.rt.deleted && this.offered(st.rec)?.folder === cwd)) {
      throw new RpcError(ErrorCode.notAllowed, PLACE_NOT_OFFERED);
    }
    return { cwd };
  }

  private usual(): { cwd: string } {
    const cwd = path.resolve(expandHome(this.runner.cfg.defaults.cwd));
    if (this.isPrivateFolder(cwd)) throw new RpcError(ErrorCode.notAllowed, 'The folder new threads start in is private, so say which folder or project this one goes in.');
    return { cwd };
  }
}

function words(m: AgentMessage): string {
  return `${connectedHeader(m.agent.name)}\n\n${m.text}`;
}
