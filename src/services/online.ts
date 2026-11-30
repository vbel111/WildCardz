import 'react-native-url-polyfill/auto';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient, processLock, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import { create } from 'zustand';
import { bluffFacts } from '@/data/bluff';
import { playerColors } from '@/theme';
import { roomCode, shuffle, uid } from '@/utils/random';
import { buildTriviaRound, type RoundQuestion } from './trivia';

/* ───────────── Types ───────────── */

export type OnlinePlayer = { id: string; name: string; color: string; host: boolean; joinedAt: number };

export type TriviaGame = {
  kind: 'trivia';
  roundKey: string;
  phase: 'question' | 'reveal' | 'final';
  round: number;
  total: number;
  question: RoundQuestion;
  answers: Record<string, { i: number; ms: number }>;
  scores: Record<string, number>;
  gained: Record<string, number>;
  deadline: number;
  seconds: number;
};

export type BluffOption = { id: string; text: string; by: string[]; real: boolean };

export type BluffGame = {
  kind: 'bluff';
  roundKey: string;
  phase: 'write' | 'vote' | 'reveal' | 'final';
  round: number;
  total: number;
  prompt: string;
  answer: string;
  fakes: Record<string, string>;
  options: BluffOption[];
  votes: Record<string, string>;
  scores: Record<string, number>;
  gained: Record<string, number>;
  deadline: number;
  seconds: number;
};

export type OnlineGame = TriviaGame | BluffGame;

export type GameSettings =
  | { kind: 'trivia'; categories: string[]; rounds: number; seconds: number }
  | { kind: 'bluff'; rounds: number };

type Action =
  | { type: 'answer'; i: number }
  | { type: 'fake'; text: string }
  | { type: 'vote'; optionId: string };

type RoomAction = Action & { roundKey: string };
export type RoomReport = { kind: 'player'; target: string } | { kind: 'answer'; roundKey: string; text: string };
type ServerPlayer = Omit<OnlinePlayer, 'color'>;
type RoomSnapshot = { game: OnlineGame | null; settings: GameSettings | null };

type Status = 'idle' | 'connecting' | 'lobby' | 'playing' | 'ended' | 'error';
/** Live link to the room. 'reconnecting' = we were in and the connection dropped. */
export type Link = 'online' | 'reconnecting' | 'hostAway';

type RoomState = {
  status: Status;
  code: string;
  me: OnlinePlayer | null;
  players: OnlinePlayer[];
  game: OnlineGame | null;
  settings: GameSettings | null;
  error: string | null;
  notice: string | null;
  link: Link;
  host: (name: string) => Promise<void>;
  join: (code: string, name: string) => Promise<void>;
  leave: () => Promise<void>;
  start: (settings: GameSettings) => void;
  next: () => void;
  act: (a: Action) => void;
  block: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  report: (report: RoomReport) => Promise<void>;
  clearNotice: () => void;
};

export const MAX_ONLINE = 12;
const BLUFF_WRITE_SECONDS = 60;
const BLUFF_VOTE_SECONDS = 30;
/** How long a dropped connection may try to come back before we give up. */
const RECONNECT_GRACE_MS = 20000;
const HEARTBEAT_MS = 5000;

const MSG_BUSY = "Couldn't reach the game server. Check your internet, or try again in a minute: rooms might be busy.";
const MSG_LOST = 'Lost connection to the room.';

/* ───────────── Supabase ───────────── */

const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const anon = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
export const onlineAvailable = Boolean(url && anon);

let client: SupabaseClient | null = null;
const supa = () => {
  if (!client && url && anon) {
    client = createClient(url, anon, {
      auth: { storage: AsyncStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, lock: processLock },
      realtime: { params: { eventsPerSecond: 20 } },
    });
  }
  return client;
};

export async function deleteOnlineGuest() {
  const sb = supa();
  if (!sb) return;
  const { data, error } = await sb.auth.getSession();
  if (error) throw new RoomError(MSG_BUSY);
  if (!data.session) return;
  const { error: deletionError } = await sb.rpc('wz_online_delete_guest');
  if (deletionError) throw new RoomError(MSG_BUSY);
  await sb.auth.signOut({ scope: 'local' });
}

/* ───────────── Store ───────────── */

let channel: RealtimeChannel | null = null;
let roomId: string | null = null;
let roomAttempt = 0;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let stateQueue = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | null = null;
let reconnectWatch: ReturnType<typeof setTimeout> | null = null;
let pendingBroadcast: ReturnType<typeof setTimeout> | null = null;
let joinedOnce = false;
const clearT = (t: ReturnType<typeof setTimeout> | null) => {
  if (t) clearTimeout(t);
  return null;
};
let triviaQueue: RoundQuestion[] = [];
let bluffQueue = shuffle(bluffFacts);

const clearTimer = () => {
  if (timer) clearTimeout(timer);
  timer = null;
};

class RoomError extends Error {}

async function command<T = unknown>(id: string, kind: string, data: unknown = {}): Promise<T> {
  const { data: result, error } = await supa()!.rpc('wz_online_command', { p_room: id, p_kind: kind, p_data: data });
  if (error) throw new RoomError(error.code === 'P0001' ? error.message : MSG_BUSY);
  return result as T;
}

const errorMessage = (error: unknown) => error instanceof RoomError ? error.message : MSG_BUSY;

const normalise = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export const useRoom = create<RoomState>()((set, get) => {
  /* host-side helpers */
  const sendNow = (game: OnlineGame | null, extra?: { settings?: GameSettings | null }) => {
    pendingBroadcast = clearT(pendingBroadcast);
    const id = roomId;
    if (!id) return;
    const state: RoomSnapshot = { game, settings: extra?.settings ?? get().settings };
    stateQueue = stateQueue.then(async () => {
      if (roomId !== id) return;
      try {
        await command(id, 'state', state);
      } catch (error) {
        if (errorMessage(error) !== MSG_BUSY) throw error;
        if (roomId === id) await command(id, 'state', state);
      }
    }).catch((error: unknown) => {
      if (roomId === id) set({ notice: errorMessage(error) });
    });
  };

  /**
   * Phase changes go out at once. Small updates (one more answer in) are batched
   * for 150 ms so 12 players answering together don't flood the realtime limit.
   */
  const broadcast = (game: OnlineGame | null, extra?: { settings?: GameSettings | null; batch?: boolean }) => {
    if (!extra?.batch) return sendNow(game, extra);
    if (pendingBroadcast) return;
    pendingBroadcast = setTimeout(() => {
      pendingBroadcast = null;
      sendNow(get().game);
    }, 150);
  };

  const commit = (game: OnlineGame | null) => {
    set({ game, status: game ? 'playing' : 'lobby' });
    broadcast(game);
    schedule(game);
  };

  const schedule = (game: OnlineGame | null) => {
    clearTimer();
    if (!game || game.phase === 'final' || game.phase === 'reveal') return;
    const wait = Math.max(0, game.deadline - Date.now());
    timer = setTimeout(() => advance(), wait + 300);
  };

  const activeIds = () => get().players.map((p) => p.id);

  const zeroScores = () => Object.fromEntries(activeIds().map((id) => [id, 0]));

  const newTrivia = (round: number, total: number, scores: Record<string, number>, seconds: number): TriviaGame | null => {
    const question = triviaQueue[round - 1];
    if (!question) return null;
    return { kind: 'trivia', roundKey: uid(), phase: 'question', round, total, question, answers: {}, scores, gained: {}, seconds, deadline: Date.now() + seconds * 1000 };
  };

  const newBluff = (round: number, total: number, scores: Record<string, number>): BluffGame => {
    if (!bluffQueue.length) bluffQueue = shuffle(bluffFacts);
    const fact = bluffQueue.pop()!;
    return {
      kind: 'bluff', roundKey: uid(), phase: 'write', round, total, prompt: fact.prompt, answer: fact.answer,
      fakes: {}, options: [], votes: {}, scores, gained: {}, seconds: BLUFF_WRITE_SECONDS,
      deadline: Date.now() + BLUFF_WRITE_SECONDS * 1000,
    };
  };

  /** Moves the current game to its next phase (host only). */
  const advance = () => {
    const { game, me } = get();
    if (!game || !me?.host) return;
    if (game.kind === 'trivia') {
      if (game.phase !== 'question') return;
      const gained: Record<string, number> = {};
      const scores = { ...game.scores };
      for (const [pid, a] of Object.entries(game.answers)) {
        if (a.i !== game.question.correct) continue;
        const speed = Math.max(0, 1 - a.ms / (game.seconds * 1000));
        const pts = 100 + Math.round(speed * 50);
        gained[pid] = pts;
        scores[pid] = (scores[pid] ?? 0) + pts;
      }
      commit({ ...game, phase: 'reveal', gained, scores });
      return;
    }
    if (game.phase === 'write') {
      const options: BluffOption[] = [{ id: 'real', text: game.answer, by: [], real: true }];
      for (const [pid, text] of Object.entries(game.fakes)) {
        const same = options.find((o) => !o.real && normalise(o.text) === normalise(text));
        if (same) same.by.push(pid);
        else options.push({ id: uid(), text, by: [pid], real: false });
      }
      commit({ ...game, phase: 'vote', options: shuffle(options), seconds: BLUFF_VOTE_SECONDS, deadline: Date.now() + BLUFF_VOTE_SECONDS * 1000 });
      return;
    }
    if (game.phase === 'vote') {
      const gained: Record<string, number> = {};
      const add = (pid: string, n: number) => (gained[pid] = (gained[pid] ?? 0) + n);
      for (const [voter, optionId] of Object.entries(game.votes)) {
        const opt = game.options.find((o) => o.id === optionId);
        if (!opt) continue;
        if (opt.real) add(voter, 200);
        else opt.by.filter((b) => b !== voter).forEach((b) => add(b, 100));
      }
      const scores = { ...game.scores };
      Object.entries(gained).forEach(([pid, n]) => (scores[pid] = (scores[pid] ?? 0) + n));
      commit({ ...game, phase: 'reveal', gained, scores });
    }
  };

  /** Host: if everyone still in the room has answered, move on (covers players who drop out). */
  const checkAllIn = () => {
    const { game, me } = get();
    if (!game || !me?.host || game.phase === 'reveal' || game.phase === 'final') return;
    const ids = activeIds();
    if (!ids.length) return;
    const done =
      game.kind === 'trivia'
        ? ids.every((id) => id in game.answers)
        : game.phase === 'write'
          ? ids.every((id) => id in game.fakes)
          : ids.every((id) => id in game.votes);
    if (done) advance();
  };

  const handleAction = (from: string, a: RoomAction) => {
    const { game } = get();
    if (!game || game.roundKey !== a.roundKey || !get().players.some((p) => p.id === from)) return;
    if (game.kind === 'trivia' && a.type === 'answer' && game.phase === 'question' && !(from in game.answers)) {
      const ms = game.seconds * 1000 - Math.max(0, game.deadline - Date.now());
      const next = { ...game, answers: { ...game.answers, [from]: { i: a.i, ms } } };
      set({ game: next });
      broadcast(next, { batch: true });
      if (activeIds().every((id) => id in next.answers)) advance();
      return;
    }
    if (game.kind === 'bluff' && a.type === 'fake' && game.phase === 'write') {
      if (from in game.fakes) return;
      const next = { ...game, fakes: { ...game.fakes, [from]: a.text } };
      set({ game: next });
      broadcast(next, { batch: true });
      if (activeIds().every((id) => id in next.fakes)) advance();
      return;
    }
    if (game.kind === 'bluff' && a.type === 'vote' && game.phase === 'vote' && !(from in game.votes)) {
      const opt = game.options.find((o) => o.id === a.optionId);
      if (!opt || opt.by.includes(from)) return;
      const next = { ...game, votes: { ...game.votes, [from]: a.optionId } };
      set({ game: next });
      broadcast(next, { batch: true });
      if (activeIds().every((id) => id in next.votes)) advance();
    }
  };

  const updateRoster = (roster: ServerPlayer[]) => {
    const players = roster.map((p) => ({
      ...p,
      color: p.host ? playerColors[0] : playerColors[1 + parseInt(p.id.slice(0, 2), 16) % (playerColors.length - 1)],
    }));
    set({ players });
    if (get().me?.host) checkAllIn();
  };

  const removeBluffContent = (target: string) => {
    const { game } = get();
    if (game?.kind !== 'bluff' || !(target in game.fakes)) return;
    const fakes = { ...game.fakes };
    delete fakes[target];
    const options = game.options.flatMap((option) => {
      if (!option.by.includes(target)) return [option];
      const by = option.by.filter((pid) => pid !== target);
      return by.length ? [{ ...option, text: fakes[by[0]], by }] : [];
    });
    const votes = Object.fromEntries(Object.entries(game.votes).filter(([, vote]) => options.some((option) => option.id === vote)));
    const moderated = { ...game, fakes, options, votes };
    set({ game: moderated });
    sendNow(moderated);
  };

  const finish = (reason: string) => {
    set({ status: 'ended', game: null, notice: reason });
    void get().leave();
  };

  const connect = async (name: string, code?: string) => {
    const previousRoom = get().leave();
    const attempt = roomAttempt;
    await previousRoom;
    if (roomAttempt !== attempt) return;
    const sb = supa();
    if (!sb) {
      set({ status: 'error', error: 'Online rooms are not set up in this build yet.' });
      return;
    }
    set({ status: 'connecting', error: null, notice: null });
    try {
      const { data, error } = await sb.auth.getSession();
      if (error) throw new RoomError(MSG_BUSY);
      if (!data.session) {
        const result = await sb.auth.signInAnonymously();
        if (result.error) throw new RoomError(MSG_BUSY);
      }
      if (roomAttempt !== attempt) return;

      let entered: { id: string; playerId: string; name: string } | undefined;
      let enteredCode = '';
      for (let i = 0; i < 4; i++) {
        enteredCode = code ?? roomCode();
        const { data: result, error: enterError } = await sb.rpc('wz_online_enter', {
          p_code: enteredCode, p_name: name, p_host: !code,
        });
        if (!enterError) {
          entered = result;
          break;
        }
        if (code || enterError.message !== 'Room code already in use.') {
          throw new RoomError(enterError.code === 'P0001' ? enterError.message : MSG_BUSY);
        }
      }
      if (!entered) throw new RoomError(MSG_BUSY);
      const { id, playerId } = entered;
      if (roomAttempt !== attempt) {
        // An overlapping join of the same room can reuse this identity.
        if (!code && roomId !== id) void command(id, 'leave').catch(() => {});
        return;
      }
      roomId = id;
      const me: OnlinePlayer = { id: playerId, name: entered.name, host: !code, joinedAt: Date.now(), color: playerColors[0] };
      set({ code: enteredCode, me });
      const ch = sb.channel(`wz-online:${id}:${playerId}`, { config: { private: true } });
      channel = ch;

      const disconnected = () => {
        if (channel !== ch || reconnectWatch) return;
        if (joinedOnce) set({ link: 'reconnecting' });
        reconnectWatch = setTimeout(() => {
          if (channel !== ch) return;
          set({ status: 'error', error: joinedOnce ? MSG_LOST : MSG_BUSY });
          void get().leave();
        }, joinedOnce ? RECONNECT_GRACE_MS : 8000);
      };

      let syncing = false;
      const sync = async (hello = false) => {
        if (channel !== ch || syncing) return;
        syncing = true;
        try {
          const roster = await command<ServerPlayer[]>(id, hello ? 'hello' : 'sync');
          if (channel !== ch) return;
          updateRoster(roster);
          const first = !joinedOnce;
          joinedOnce = true;
          reconnectWatch = clearT(reconnectWatch);
          set({ link: 'online', ...(first && get().status === 'connecting' ? { status: 'lobby' as const } : {}) });
          if (hello && me.host) sendNow(get().game);
        } catch (err) {
          if (channel !== ch) return;
          const message = errorMessage(err);
          if (message !== MSG_BUSY) {
            if (joinedOnce) finish(message);
            else {
              set({ status: 'error', error: message });
              void get().leave();
            }
          } else disconnected();
        } finally {
          syncing = false;
        }
      };

      ch.on('broadcast', { event: 'roster' }, ({ payload }) => {
        if (channel === ch) updateRoster(payload as ServerPlayer[]);
      });
      ch.on('broadcast', { event: 'state' }, ({ payload }) => {
        if (channel !== ch || me.host) return;
        const state = payload as RoomSnapshot;
        set({ ...state, status: state.game ? 'playing' : 'lobby' });
      });
      ch.on('broadcast', { event: 'hello' }, () => {
        if (channel === ch && me.host) sendNow(get().game);
      });
      ch.on('broadcast', { event: 'action' }, ({ payload }) => {
        if (channel === ch && me.host) handleAction(payload.from, payload.action);
      });
      ch.on('broadcast', { event: 'player_deleted' }, ({ payload }) => {
        if (channel === ch && me.host) removeBluffContent(payload.target);
      });
      ch.on('broadcast', { event: 'ended' }, ({ payload }) => {
        if (channel === ch) finish(payload.reason);
      });

      disconnected();
      ch.subscribe((status) => {
        if (channel !== ch) return;
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
        if (status === 'SUBSCRIBED') {
          void sync(true);
          heartbeat = setInterval(() => void sync(!!reconnectWatch), HEARTBEAT_MS);
        } else {
          disconnected();
        }
      });
    } catch (error) {
      if (roomAttempt === attempt) set({ status: 'error', error: errorMessage(error) });
    }
  };

  const moderatePlayer = async (kind: 'remove' | 'block', target: string) => {
    const id = roomId;
    const me = get().me;
    if (!id || !me) throw new RoomError('The room has closed.');
    const roster = await command<ServerPlayer[]>(id, kind, { target });
    if (roomId !== id) return;
    if (me.host) {
      removeBluffContent(target);
      updateRoster(roster);
    } else {
      finish('Player blocked. You left the room.');
    }
  };

  return {
    status: 'idle',
    code: '',
    me: null,
    players: [],
    game: null,
    settings: null,
    error: null,
    notice: null,
    link: 'online',

    host: (name) => connect(name),
    join: (code, name) => connect(name, code.toUpperCase()),

    leave: async () => {
      roomAttempt++;
      clearTimer();
      reconnectWatch = clearT(reconnectWatch);
      pendingBroadcast = clearT(pendingBroadcast);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      const id = roomId;
      const ch = channel;
      roomId = null;
      channel = null;
      joinedOnce = false;
      stateQueue = Promise.resolve();
      const keep = get().status === 'error' || get().status === 'ended';
      set({ status: keep ? get().status : 'idle', code: '', me: null, players: [], game: null, settings: null, link: 'online' });
      if (id) void command(id, 'leave').catch(() => {});
      if (ch) await supa()?.removeChannel(ch);
    },

    start: (settings) => {
      if (!get().me?.host) return;
      set({ settings });
      const scores = zeroScores();
      if (settings.kind === 'trivia') {
        triviaQueue = buildTriviaRound(settings.categories, settings.rounds);
        const total = Math.min(settings.rounds, triviaQueue.length);
        commit(newTrivia(1, total, scores, settings.seconds));
      } else {
        bluffQueue = shuffle(bluffFacts);
        commit(newBluff(1, settings.rounds, scores));
      }
    },

    /** Host: go from reveal to the next round, or to the final scores. */
    next: () => {
      const { game, settings, me } = get();
      if (!game || !me?.host) return;
      if (game.phase === 'final') {
        commit(null);
        return;
      }
      if (game.round >= game.total) {
        commit({ ...game, phase: 'final' });
        return;
      }
      if (game.kind === 'trivia' && settings?.kind === 'trivia') {
        commit(newTrivia(game.round + 1, game.total, game.scores, settings.seconds));
      } else if (game.kind === 'bluff') {
        commit(newBluff(game.round + 1, game.total, game.scores));
      }
    },

    act: (action) => {
      const { me, game } = get();
      const id = roomId;
      if (!me || !id || !game) return;
      if (action.type === 'fake' && (game.kind !== 'bluff' || game.phase !== 'write')) return;
      const submission: RoomAction = { ...action, roundKey: game.roundKey };

      // Non-text choices made by the host can be applied immediately.
      if (me.host && submission.type !== 'fake') {
        handleAction(me.id, submission);
        return;
      }

      void command<RoomAction>(id, 'action', submission).then((accepted) => {
        if (roomId !== id) return;
        if (me.host) {
          handleAction(me.id, accepted);
          return;
        }
        const current = get().game;
        if (!current || current.roundKey !== accepted.roundKey || current.phase !== game.phase) return;
        if (current.kind === 'trivia' && accepted.type === 'answer' && !(me.id in current.answers)) {
          set({ game: { ...current, answers: { ...current.answers, [me.id]: { i: accepted.i, ms: 0 } } } });
        } else if (current.kind === 'bluff' && accepted.type === 'fake' && current.roundKey === accepted.roundKey) {
          set({ game: { ...current, fakes: { ...current.fakes, [me.id]: accepted.text } } });
        } else if (current.kind === 'bluff' && accepted.type === 'vote' && !(me.id in current.votes)) {
          set({ game: { ...current, votes: { ...current.votes, [me.id]: accepted.optionId } } });
        }
      }).catch((error: unknown) => {
        if (roomId === id) set({ notice: errorMessage(error) });
      });
    },

    block: (target) => moderatePlayer('block', target),
    remove: (target) => moderatePlayer('remove', target),
    report: async (report) => {
      if (!roomId) throw new RoomError('The room has closed.');
      await command(roomId, 'report', report);
    },

    clearNotice: () => set({ notice: null }),
  };
});

// Keep the persisted guest session fresh while the native app is in use.
AppState.addEventListener('change', (state) => {
  if (!client) return;
  if (state === 'active') void client.auth.startAutoRefresh();
  else void client.auth.stopAutoRefresh();
});
