// Ahead/behind for each space's repo, counted the way Herdr's own sidebar counts them: at the
// space's first terminal's folder, against its upstream as last fetched. This never fetches,
// so "behind" shows once something has (you, an agent, an editor).
import { exec, spaces, panes, window, watchFolder, checking } from "herdr";

const TICK = 2000; // how often to look for places whose counts could have changed
const FALLBACK = 60000; // recount every place in view at least this often
const TIMEOUT = 10000; // a git call on a slow machine gives up after this

// Where each space is now: its first terminal's live folder, else the folder it was made in.
function places(activeOnly) {
  const list = spaces().filter((s) => !activeOnly || s.active);
  const spaceOf = new Map();
  for (const s of list) for (const t of s.tabs ?? []) spaceOf.set(t.id, s.id);
  const first = new Map();
  for (const p of panes()) {
    const id = spaceOf.get(p.tab);
    if (id && p.terminal && p.cwd && !first.has(id)) first.set(id, p.cwd);
  }
  return list.map((s) => {
    const machine = s.machine ?? null;
    const cwd = first.get(s.id) ?? s.folder;
    return { id: s.id, machine, cwd, key: JSON.stringify([machine, cwd]) };
  }).filter((p) => p.cwd);
}

export class GitCounts {
  // activeOnly: count just the shown space (the top bar); otherwise every space (the sidebar).
  constructor(cx, activeOnly) {
    this.activeOnly = activeOnly;
    this.on = false; // the layout's option, as render last read it; off, it runs no git and watches nothing
    this.switched = false; // the option changed since the last tick
    this.counts = {}; // place key -> { ahead, behind }; null: not a repo, or no upstream
    this.checked = {}; // place key -> when it was last counted
    this.at = {}; // space id -> its place key
    this.repos = {}; // local place key -> its repo's git folder, null when not a repo
    this.watching = new Map(); // git folder -> its pending watch
    this.busy = {}; // pane -> running something (a command, or an agent's turn)
    this.pending = new Set();
    if (checking()) return;
    // Paused while the window isn't presented, except to act on a change of the option.
    cx.timer.every(TICK, (cx) => { if (window()?.visible || this.switched) this.tick(cx); });
  }

  // Render passes the option in: a mod reads layoutOptions() in render, which also redraws it when
  // the option changes. The next tick counts or clears, even while the window is covered.
  show(on) {
    if (on === this.on) return;
    this.on = on;
    this.switched = true;
  }

  // The space's counts, or null when there's nothing to show.
  get(space) {
    if (!this.on) return null;
    const g = this.counts[this.at[space]];
    return g && (g.ahead || g.behind) ? g : null;
  }

  tick(cx) {
    const now = Date.now();
    this.switched = false;
    // Off, nothing is in view: the cleanup below forgets every count and stops every watch.
    const list = this.on ? places(this.activeOnly) : [];
    this.at = Object.fromEntries(list.map((p) => [p.id, p.key]));
    const keys = new Set(list.map((p) => p.key));
    // Forget places no longer in view, and stop watching repos none of them is in.
    for (const k of Object.keys(this.counts)) if (!keys.has(k)) {
      delete this.counts[k];
      delete this.checked[k];
      delete this.repos[k];
    }
    const repos = new Set(Object.values(this.repos).filter(Boolean));
    for (const [repo, w] of this.watching) if (!repos.has(repo)) {
      this.watching.delete(repo);
      w.cancel();
    }
    for (const k of keys) if (!(k in this.counts) || now - (this.checked[k] ?? 0) > FALLBACK) this.pending.add(k);
    // A command or an agent's turn that just ended may have fetched, pulled or committed.
    const spaceOf = new Map();
    for (const s of spaces()) for (const t of s.tabs ?? []) spaceOf.set(t.id, s.id);
    const busy = {};
    for (const p of panes()) {
      if (!p.terminal) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      const key = this.at[spaceOf.get(p.tab)];
      if (key && this.busy[p.pane] && !busy[p.pane]) this.sameRepo(key).forEach((k) => this.pending.add(k));
    }
    this.busy = busy;
    if (this.pending.size) this.refresh(cx);
  }

  // The place and every other one in its repo: a commit or fetch there moves them all.
  sameRepo(key) {
    const repo = this.repos[key];
    return [key, ...(repo ? Object.keys(this.repos).filter((k) => this.repos[k] === repo) : [])];
  }

  // One count at a time, each place once however often it was asked for meanwhile.
  refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      let changed = false;
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        for (const k of keys) if (await this.count(k, cx)) changed = true;
      }
      this.refreshing = false;
      if (changed) cx.notify();
    });
  }

  // Counts one place; true when what it shows changed.
  async count(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    let next = null;
    try {
      const r = await exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on, timeout: TIMEOUT });
      if (r.code === 0) {
        const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number);
        next = { ahead, behind };
      }
      // Local repos are also watched, so a fetch shows within a tick rather than at the fallback.
      if (!on && !(key in this.repos)) {
        const g = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: TIMEOUT });
        this.repos[key] = g.code === 0 ? g.stdout.replace(/\n$/, "") : null;
        if (this.repos[key]) this.watch(this.repos[key], cx);
      }
    } catch {
      // Couldn't ask (a machine away): keep what it showed and ask again at the fallback.
      this.counts[key] ??= null;
      return false;
    }
    const before = JSON.stringify(this.counts[key] ?? null);
    this.counts[key] = next;
    return before !== JSON.stringify(next);
  }

  // Marks the repo's places due whenever its git folder changes; the next tick counts them.
  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    let w = watchFolder(repo);
    this.watching.set(repo, w);
    cx.spawn(async () => {
      try {
        for (;;) {
          await w;
          if (this.watching.get(repo) !== w) return; // stopped: no place in view is in it
          for (const [k, r] of Object.entries(this.repos)) if (r === repo) this.pending.add(k);
          w = watchFolder(repo);
          this.watching.set(repo, w);
        }
      } catch {}
      if (this.watching.get(repo) === w) this.watching.delete(repo);
    });
  }
}
