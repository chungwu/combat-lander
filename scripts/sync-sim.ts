/**
 * Deterministic multiplayer simulation.
 *
 * Runs the real ServerLanderEngine and several ClientLanderEngines in one
 * process, connected by a simulated network with per-client latency, on a
 * virtual clock. Messages go through the same encodings as production
 * (MessagePack server -> client, JSON client -> server).
 *
 * Run with: npm run test:sync
 */
import { ClientLanderEngine } from "@/game/client-engine";
import { STEPS_PER_SECOND } from "@/game/constants";
import { LanderGameState } from "@/game/game-state";
import { PACKR } from "@/game/packr";
import { ServerLanderEngine } from "@/game/server-engine";
import { ClientMessage, GameInputEvent, ServerMessage } from "@/messages";
import { World } from "@dimforge/rapier2d";

const STEP_MS = 1000 / STEPS_PER_SECOND;
const realLog = console.log;
const VERBOSE = process.argv.includes("--verbose");
if (!VERBOSE) {
  console.log = () => {};
}

// ---- Virtual clock + network ------------------------------------------------

let now = 1_000;
Object.defineProperty(performance, "now", { value: () => now, configurable: true });

let tick = 0;
let pending: { at: number; seq: number; fn: () => void }[] = [];
let seq = 0;
function schedule(delayTicks: number, fn: () => void) {
  pending.push({ at: tick + delayTicks, seq: seq++, fn });
}
function deliverDue() {
  const due = pending.filter((p) => p.at <= tick).sort((a, b) => a.at - b.at || a.seq - b.seq);
  pending = pending.filter((p) => p.at > tick);
  for (const p of due) p.fn();
}

// ---- Simulated peers --------------------------------------------------------

interface SimClient {
  id: string;
  latency: number; // one-way, in ticks
  connected: boolean;
  engine?: ClientLanderEngine;
  conn: { id: string; send(data: Uint8Array): void };
  socket: { id: string; send(data: string): void };
}

class Sim {
  clients: SimClient[] = [];
  server: ServerLanderEngine;

  constructor() {
    const room = {
      broadcast: (data: Uint8Array) => {
        for (const c of this.clients) {
          if (c.connected) c.conn.send(data);
        }
      },
    };
    this.server = new ServerLanderEngine(room as any);
    // We drive the server's timer ourselves.
    (this.server as any).maybeStart = () => {};
  }

  connect(id: string, latency: number) {
    const client: SimClient = {
      id,
      latency,
      connected: true,
      conn: {
        id,
        send: (data) => {
          const copy = data.slice();
          schedule(latency, () => client.connected && this.receive(client, copy));
        },
      },
      socket: {
        id,
        send: (data) => {
          schedule(latency, () => client.connected && this.server.handleMessage(client.conn as any, JSON.parse(data) as ClientMessage));
        },
      },
    };
    this.clients.push(client);
    schedule(latency, () => this.server.onConnect(client.conn as any));
    return client;
  }

  disconnect(client: SimClient) {
    client.connected = false;
    this.server.onDisconnect(client.conn as any);
  }

  // Mirrors hooks/game-hooks.ts
  private receive(client: SimClient, data: Uint8Array) {
    const msg = PACKR.unpack(data) as ServerMessage;
    if (msg.type === "init") {
      const game = LanderGameState.createFromFull(msg.payload);
      client.engine = new ClientLanderEngine(game, client.socket as any, msg.time);
    } else {
      client.engine!.handleMessage(msg);
    }
  }

  step(n = 1) {
    for (let i = 0; i < n; i++) {
      tick += 1;
      now += STEP_MS;
      deliverDue();
      this.server.timerStep();
      for (const c of this.clients) {
        if (c.connected && c.engine) c.engine.timerStep();
      }
    }
  }

  seconds(s: number) {
    this.step(Math.round(s * STEPS_PER_SECOND));
  }

  input(client: SimClient, event: GameInputEvent) {
    client.engine!.processLocalInput(event);
  }
}

// ---- State comparison -------------------------------------------------------

type LanderPos = { id: string; x: number; y: number; rot: number };

function landersFromSnapshot(snapshot: any): LanderPos[] {
  const world = World.restoreSnapshot(snapshot.world);
  try {
    return snapshot.landers.map((l: any) => {
      const c = world.getCollider(l.handle);
      return { id: l.id, x: c.translation().x, y: c.translation().y, rot: c.rotation() };
    });
  } finally {
    world.free();
  }
}

function liveLanders(game: LanderGameState): LanderPos[] {
  return game.landers.map((l) => ({ id: l.id, x: l.x, y: l.y, rot: l.rotation }));
}

/**
 * Compares each client's live state with the server's snapshot at the same
 * timestep. Returns the largest position error and any lander-set mismatch.
 */
function divergence(sim: Sim) {
  let maxErr = 0;
  const problems: string[] = [];
  const serverSnaps: any[] = (sim.server as any).snapshots;
  for (const c of sim.clients) {
    if (!c.connected || !c.engine) continue;
    const t = c.engine.timestep;
    const snap = serverSnaps.find((s) => s.time === t);
    if (!snap) {
      problems.push(`${c.id}: server has no snapshot at ${t} (server at ${sim.server.timestep})`);
      continue;
    }
    const serverLanders = landersFromSnapshot(snap.snapshot);
    const clientLanders = liveLanders(c.engine.game);
    const sIds = serverLanders.map((l) => l.id).sort().join(",");
    const cIds = clientLanders.map((l) => l.id).sort().join(",");
    if (sIds !== cIds) {
      problems.push(`${c.id}@${t}: landers differ; server=[${sIds}] client=[${cIds}]`);
    }
    for (const sl of serverLanders) {
      const cl = clientLanders.find((l) => l.id === sl.id);
      if (cl) maxErr = Math.max(maxErr, Math.hypot(sl.x - cl.x, sl.y - cl.y));
    }
  }
  return { maxErr, problems };
}

/** Random thrusting, turning and firing for `seconds`, then releases every control. */
function playRandomly(sim: Sim, peers: SimClient[], seconds: number, seed = 12345) {
  let rng = seed;
  const rand = () => ((rng = (rng * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const held = new Map<string, boolean>();
  for (let i = 0; i < seconds * STEPS_PER_SECOND; i++) {
    for (const p of peers) {
      if (!p.engine?.selfLander) continue;
      if (rand() < 0.08) {
        const dir = (["up", "left", "right"] as const)[Math.floor(rand() * 3)];
        const key = `${p.id}:${dir}`;
        const active = !held.get(key);
        held.set(key, active);
        sim.input(p, dir === "up" ? { type: "thrust", dir, active } : { type: "rotate", dir, active });
      }
      if (rand() < 0.01) {
        sim.input(p, { type: "fire-rocket", rocketType: "small", id: `r${seed}-${i}-${p.id}` });
      }
    }
    sim.step(1);
  }
  for (const [key, active] of held) {
    if (!active) continue;
    const [id, dir] = key.split(":") as [string, "up" | "left" | "right"];
    const p = peers.find((x) => x.id === id)!;
    if (p.connected) {
      sim.input(p, dir === "up" ? { type: "thrust", dir, active: false } : { type: "rotate", dir, active: false });
    }
  }
}

/**
 * Runs `act` for one player from several random starting spots and reports any
 * run where the lander's center ends up above the ceiling.
 */
function ceilingTrials(act: (sim: Sim, a: SimClient) => void, trials = 8) {
  const errors: string[] = [];
  for (let trial = 0; trial < trials; trial++) {
    const { sim, a } = startTwoPlayers();
    const h = sim.server.game.moon.worldHeight;
    act(sim, a);
    let maxY = -Infinity;
    for (let i = 0; i < 8 * STEPS_PER_SECOND; i++) {
      sim.step(1);
      const lander = sim.server.game.landers.find((l) => l.id === "aaaa");
      if (lander) maxY = Math.max(maxY, lander.y);
    }
    if (maxY > h) errors.push(`trial ${trial}: lander reached y=${maxY.toFixed(1)}, above the ceiling at ${h}`);
  }
  return errors;
}

// ---- Scenarios --------------------------------------------------------------

const settings = (name: string) => ({ name, color: "ruby" as const });
const options = { infiniteFuel: true, infiniteHealth: true };

function startTwoPlayers(latA = 3, latB = 3) {
  const sim = new Sim();
  const a = sim.connect("aaaa", latA);
  const b = sim.connect("bbbb", latB);
  sim.step(20);
  a.engine!.startGame(settings("A"), options);
  sim.step(20);
  b.engine!.joinGame(settings("B"));
  sim.step(20);
  return { sim, a, b };
}

const scenarios: Record<string, () => string[]> = {
  "full thrust straight up cannot fly through the ceiling"() {
    return ceilingTrials((sim, a) => {
      sim.input(a, { type: "thrust", dir: "up", active: true });
    });
  },

  "rocket recoil near the ceiling cannot push a lander through it"() {
    return ceilingTrials((sim, a) => {
      sim.input(a, { type: "thrust", dir: "up", active: true });
      sim.seconds(1.5);
      // Firing pushes the lander the opposite way to the rocket, i.e. up.
      sim.input(a, { type: "fire-rocket", rocketType: "big", id: `big-${tick}` });
      sim.step(4);
      sim.input(a, { type: "fire-rocket", rocketType: "small", id: `small-${tick}` });
    });
  },

  "rockets and landers cannot be driven through the ground"() {
    const errors: string[] = [];
    for (let trial = 0; trial < 6; trial++) {
      const { sim, a } = startTwoPlayers();
      const lander = sim.server.game.landers.find((l) => l.id === "aaaa")!;
      // Even trials: upright, firing rockets straight down at the ground.
      // Odd trials: upside down and falling, so recoil drives the lander down.
      if (trial % 2 === 1) {
        for (const c of [sim.server, ...sim.clients.map((c) => c.engine!)]) {
          const l = c.game.landers.find((l) => l.id === "aaaa")!;
          l.body.setRotation(Math.PI, true);
          l.body.setLinvel({ x: 0, y: -250 }, true);
        }
      }
      sim.input(a, { type: "fire-rocket", rocketType: "big", id: `big-${trial}` });
      sim.step(2);
      sim.input(a, { type: "fire-rocket", rocketType: "small", id: `small-${trial}` });
      let minY = Infinity;
      for (let i = 0; i < 4 * STEPS_PER_SECOND; i++) {
        sim.step(1);
        for (const obj of sim.server.game.steppables()) minY = Math.min(minY, obj.y);
      }
      if (minY < 0) errors.push(`trial ${trial}: an object reached y=${minY.toFixed(1)}, below the ground`);
      void lander;
    }
    return errors;
  },

  "crossing the wrap seam fast cannot slip through the ceiling"() {
    const errors: string[] = [];
    for (const [x, vx] of [[985, 400], [995, 250], [15, -400], [5, -250], [999, 600], [1, -600]]) {
      for (const vy of [150, 300, 500]) {
        const { sim } = startTwoPlayers();
        const lander = sim.server.game.landers.find((l) => l.id === "aaaa")!;
        const h = sim.server.game.moon.worldHeight;
        lander.body.setTranslation({ x, y: h - 40 }, true);
        lander.body.setLinvel({ x: vx, y: vy }, true);
        let maxY = -Infinity;
        for (let i = 0; i < 30; i++) {
          sim.step(1);
          maxY = Math.max(maxY, sim.server.game.landers.find((l) => l.id === "aaaa")!.y);
        }
        if (maxY > h) errors.push(`start x=${x} v=(${vx},${vy}): reached y=${maxY.toFixed(1)} above the ceiling at ${h}`);
      }
    }
    return errors;
  },

  "joining player is not erased by a late input from another player"() {
    const { sim, a } = startTwoPlayers();
    const c = sim.connect("cccc", 3);
    sim.step(20);
    c.engine!.joinGame(settings("C"));
    // A's input is stamped one tick after C's join, so the server receives it
    // after the join but must rewind to before the moment it added C.
    sim.step(1);
    sim.input(a, { type: "thrust", dir: "up", active: true });
    sim.seconds(1);
    const errors: string[] = [];
    if (!sim.server.game.landers.some((l) => l.id === "cccc")) {
      errors.push("server lost C's lander after a rewind");
    }
    for (const cl of sim.clients) {
      if (!cl.engine!.game.landers.some((l) => l.id === "cccc")) {
        errors.push(`${cl.id} does not see C's lander`);
      }
    }
    return errors;
  },

  "an idle player keeps accepting server syncs"() {
    const { sim, a, b } = startTwoPlayers();
    sim.input(a, { type: "thrust", dir: "up", active: true });
    sim.step(5);
    sim.input(a, { type: "thrust", dir: "up", active: false });
    // A idles long enough for the server to garbage-collect A's old inputs,
    // while B keeps playing.
    for (let i = 0; i < 30; i++) {
      sim.input(b, { type: "rotate", dir: "left", active: i % 2 === 0 });
      sim.seconds(1);
    }
    const lastSync = (a.engine as any).lastSyncTimestep as number;
    const behind = a.engine!.timestep - lastSync;
    return behind > 2 * 5 * STEPS_PER_SECOND
      ? [`A has rejected every sync for ${behind} steps (last accepted at ${lastSync})`]
      : [];
  },

  "clients converge with the server after busy play"() {
    const sim = new Sim();
    const peers = [sim.connect("p1", 2), sim.connect("p2", 5), sim.connect("p3", 9)];
    sim.step(20);
    peers[0].engine!.startGame(settings("P1"), options);
    sim.step(30);
    peers[1].engine!.joinGame(settings("P2"));
    peers[2].engine!.joinGame(settings("P3"));
    sim.step(30);
    playRandomly(sim, peers, 20);
    // Quiet period covering at least two server syncs.
    sim.seconds(12);
    const { maxErr, problems } = divergence(sim);
    if (maxErr > 0.01) problems.push(`clients diverge from the server by up to ${maxErr.toFixed(2)} units`);
    return problems;
  },

  "clients converge through a mid-game join and leave"() {
    const sim = new Sim();
    const peers = [sim.connect("p1", 2), sim.connect("p2", 6), sim.connect("p3", 11)];
    sim.step(20);
    peers[0].engine!.startGame(settings("P1"), options);
    sim.step(30);
    peers[1].engine!.joinGame(settings("P2"));
    sim.step(30);
    const late = peers[2];
    const errors: string[] = [];
    playRandomly(sim, peers.slice(0, 2), 4, 1);
    late.engine!.joinGame(settings("P3"));
    playRandomly(sim, peers, 4, 2);
    sim.disconnect(peers[1]);
    playRandomly(sim, [peers[0], late], 6, 3);
    sim.seconds(12);
    const ids = sim.server.game.landers.map((l) => l.id).sort().join(",");
    if (ids !== "p1,p3") errors.push(`server landers are [${ids}], expected [p1,p3]`);
    const { maxErr, problems } = divergence(sim);
    if (maxErr > 0.01) problems.push(`clients diverge from the server by up to ${maxErr.toFixed(2)} units`);
    return [...errors, ...problems];
  },

  "a name change survives a server rewind"() {
    const { sim, a, b } = startTwoPlayers(3, 8);
    sim.input(b, { type: "thrust", dir: "up", active: true });
    a.engine!.setPlayerSettings({ name: "Renamed", color: "blue" });
    sim.seconds(2);
    const errors: string[] = [];
    const lander = sim.server.game.landers.find((l) => l.id === "aaaa");
    if (lander?.name !== "Renamed") errors.push(`server name is ${lander?.name}`);
    sim.seconds(6);
    for (const c of sim.clients) {
      const l = c.engine!.game.landers.find((l) => l.id === "aaaa");
      if (l?.name !== "Renamed" || l?.color !== "blue") errors.push(`${c.id} sees ${l?.name}/${l?.color}`);
    }
    return errors;
  },

  "a player cannot steer someone else's lander"() {
    const { sim, b } = startTwoPlayers();
    b.socket.send(JSON.stringify({
      type: "input", gameId: sim.server.game.id, time: b.engine!.timestep,
      playerId: "aaaa", event: { type: "thrust", dir: "up", active: true },
    }));
    sim.step(10);
    const a = sim.server.game.landers.find((l) => l.id === "aaaa");
    return a?.thrustingUp ? ["B was able to thrust A's lander"] : [];
  },

  "a client cannot spawn landers with forged join events"() {
    const { sim, b } = startTwoPlayers();
    b.socket.send(JSON.stringify({
      type: "input", gameId: sim.server.game.id, time: b.engine!.timestep, playerId: "bbbb",
      event: { type: "joined", playerId: "ghost", name: "Ghost", color: "ruby", startX: 100, startY: 500 },
    }));
    sim.step(10);
    return sim.server.game.landers.some((l) => l.id === "ghost") ? ["forged lander was created"] : [];
  },

  "joining twice does not create duplicate landers"() {
    const { sim, b } = startTwoPlayers();
    b.engine!.joinGame(settings("B"));
    sim.step(20);
    const count = sim.server.game.landers.filter((l) => l.id === "bbbb").length;
    return count !== 1 ? [`B has ${count} landers on the server`] : [];
  },

  "a disconnected player's lander is removed everywhere"() {
    const { sim, a, b } = startTwoPlayers();
    sim.input(a, { type: "thrust", dir: "up", active: true });
    sim.step(10);
    sim.disconnect(a);
    sim.seconds(2);
    const errors: string[] = [];
    if (sim.server.game.landers.some((l) => l.id === "aaaa")) errors.push("server still has A's lander");
    if (b.engine!.game.landers.some((l) => l.id === "aaaa")) errors.push("B still sees A's lander");
    return errors;
  },

  "a reconnect that overlaps the old connection keeps the player"() {
    const { sim, a } = startTwoPlayers();
    // The same id connects again before the old socket's close is noticed.
    sim.server.onConnect(a.conn as any);
    sim.server.onDisconnect(a.conn as any);
    sim.step(10);
    return sim.server.game.landers.some((l) => l.id === "aaaa") ? [] : ["A's lander was removed though A is still connected"];
  },

  "an input stamped at the reset step is not lost"() {
    const sim = new Sim();
    const a = sim.connect("aaaa", 3);
    const b = sim.connect("bbbb", 3);
    sim.step(20);
    a.engine!.startGame(settings("A"), options);
    // Deliver the reset to A, then thrust before A's next step so the
    // input carries the reset's timestep.
    for (let i = 0; i < 20 && a.engine!.selfLander === undefined; i++) sim.step(1);
    sim.input(a, { type: "thrust", dir: "up", active: true });
    sim.step(20);
    const lander = sim.server.game.landers.find((l) => l.id === "aaaa");
    const errors = lander?.thrustingUp ? [] : ["server never applied A's first input"];
    const seen = b.engine!.game.landers.find((l) => l.id === "aaaa");
    if (!seen?.thrustingUp) errors.push("B never applied A's first input");
    return errors;
  },
};

// ---- Runner -----------------------------------------------------------------

const only: string[] = process.argv.slice(2).filter((a: string) => !a.startsWith("--"));
let failed = 0;
for (const [name, fn] of Object.entries(scenarios)) {
  if (only.length && !only.some((o) => name.includes(o))) continue;
  pending = [];
  let errors: string[];
  try {
    errors = fn();
  } catch (e: any) {
    errors = [`threw: ${e?.stack ?? e}`];
  }
  if (errors.length) {
    failed++;
    realLog(`FAIL  ${name}`);
    for (const e of errors) realLog(`        ${e}`);
  } else {
    realLog(`ok    ${name}`);
  }
}
realLog(failed ? `\n${failed} scenario(s) failed` : "\nall scenarios passed");
process.exit(failed ? 1 : 0);
