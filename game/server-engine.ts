import { ClientMessage, GameInputEvent, PlayerInputMessage, ResetOptions, ResetPendingMessage, SERVER_ONLY_INPUT_EVENTS, ServerMessage } from "@/messages";
import { Vector2 } from "@dimforge/rapier2d";
import type { Connection, Server } from "partyserver";
import { BaseLanderEngine } from "./engine";
import { GameOptions, LanderGameState } from "./game-state";
import { Lander } from "./objects/lander";
import { PACKR } from "./packr";
import { LANDER_COLORS, LANDING_PAD_STATS, LanderColor, PARTIAL_SYNC_FREQ, RESET_GAME_WAIT, SERVER_SNAPSHOT_FREQ, SERVER_SNAPSHOT_GC_FREQ, WON_GAME_WAIT as END_GAME_WAIT, STEPS_PER_SECOND } from "./constants";
import random from "lodash/random";
import { sortBy } from "lodash";

export class ServerLanderEngine extends BaseLanderEngine {
  private shouldImmediatelyBroadcastSync = false;
  private viewerIds: string[] = [];
  private intervalId: any | undefined;
  private lastSyncTimestep: number = 0;
  private resetTimestamp: number | undefined = undefined;
  private resetCause: ResetPendingMessage["cause"] | undefined = undefined;
  private resetTimer: ReturnType<typeof setTimeout> | undefined;
  private inputQueue: PlayerInputMessage[] = [];

  constructor(private room: Pick<Server, "broadcast">) {
    const game = LanderGameState.createNew({
      options: {
        infiniteFuel: true,
        infiniteHealth: true,
      }
    });
    super(game, SERVER_SNAPSHOT_FREQ);
    this.saveSnapshot();
  }

  private pickColor() {
    const usedColors = this.game.landers.map(s => s.color);
    let availableColors = LANDER_COLORS.filter(x => !usedColors.includes(x));
    if (availableColors.length === 0) {
      availableColors = LANDER_COLORS;
    }
    return availableColors[random(0, availableColors.length - 1)];
  }

  private randomStartingLocation() {
    return new Vector2(
      Math.random() * this.game.moon.worldWidth,
      this.game.moon.worldHeight * 0.5
    );
  }

  /**
   * Adds a lander directly to the current state. Only use this while building
   * a fresh game (no snapshots to rewind to); mid-game joins must go through
   * `applyServerEvent` so that a rewind replays them.
   */
  private addPlayer(opts: { id: string, name: string, color?: LanderColor }) {
    const existing = this.game.landers.find(l => l.id === opts.id);
    if (existing) {
      return existing;
    }
    const lander = Lander.create(this.game, {
      ...opts,
      startingLocation: this.randomStartingLocation(),
      color: opts.color ?? this.pickColor()
    });
    this.game.landers.push(lander);
    return lander;
  }

  /**
   * Records a server-originated event (join, leave, player info) at the
   * current timestep, applies it now, and broadcasts it to every client.
   * Because it lives in `playerInputs`, rewinding to an earlier snapshot
   * replays it instead of losing it.
   */
  private applyServerEvent(playerId: string, event: GameInputEvent) {
    const msg: PlayerInputMessage = {
      type: "input",
      playerId,
      gameId: this.game.id,
      time: this.timestep,
      event,
    };
    this.savePlayerEvent(msg);
    // Equivalent to applying it at the start of this step; the replay at
    // this timestep is then a no-op.
    this.game.applyPlayerInput(playerId, event, this.timestep);
    this.broadcast(msg);
  }

  handleMessage(sender: Connection, msg: ClientMessage) {
    if (msg.gameId !== this.game.id) {
      console.log(`[${this.timestep}] GOT obsolete message for ${msg.gameId}`);
      return;
    }
    console.log(`[${this.timestep}] GOT MESSAGE @ ${msg.time} of ${msg.type}`)
    if (msg.type === "join") {
      if (!this.game.landers.some(l => l.id === sender.id)) {
        const start = this.randomStartingLocation();
        this.applyServerEvent(sender.id, {
          type: "joined",
          playerId: sender.id,
          name: msg.name,
          color: msg.color ?? this.pickColor(),
          startX: start.x,
          startY: start.y,
        });
      }
      this.send(sender, this.makeResetMessage());
      this.broadcast(this.makePartialMessage());
    } else if (msg.type === "input") {
      if (!this.acceptInput(sender, msg)) {
        return;
      }
      this.inputQueue.push(msg);
      this.broadcast(msg);
    } else if (msg.type === "request-start") {
      if (this.game.landers.length > 0) {
        // Someone else already started; treat this as a join instead of
        // resetting the game out from under them.
        this.handleMessage(sender, {
          type: "join",
          gameId: msg.gameId,
          time: msg.time,
          name: msg.playerSettings.name,
          color: msg.playerSettings.color,
        });
        return;
      }
      this.addPlayer({
        id: sender.id,
        name: msg.playerSettings.name,
        color: msg.playerSettings.color
      });
      this.resetGame(msg.options, {preserveMap: true, preserveScores: false});
    } else if (msg.type === "request-reset") {
      // Reset in 10 seconds
      const waitTime = 1000 * RESET_GAME_WAIT;
      this.resetTimestamp = new Date().getTime() + waitTime;
      this.resetCause = "requested";
      this.broadcast(this.makeResetPendingMessage("requested", this.resetTimestamp));
      this.scheduleReset(() => {
        if (this.resetTimestamp != undefined) {
          // Really reset the game!
          this.resetGame(msg.options, msg.resetOptions);
        }
      }, waitTime);
    } else if (msg.type === "cancel-reset") {
      clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
      this.resetTimestamp = undefined;
      this.resetCause = undefined;
      this.broadcast({
        type: "reset-cancelled",
        time: this.timestep,
        gameId: this.game.id,
      });
    } else if (msg.type === "player-info") {
      if (this.game.landers.some(l => l.id === sender.id)) {
        this.applyServerEvent(sender.id, {
          type: "player-info",
          name: msg.name,
          color: msg.color,
        });
      }
    } else if (msg.type === "chat") {
      this.broadcast({ ...msg, playerId: sender.id });
    }
  }

  /**
   * Validates a client's input and normalizes it in place. Returns false if
   * the input should be dropped.
   */
  private acceptInput(sender: Connection, msg: PlayerInputMessage) {
    // Clients may only control their own lander, and only with control events.
    msg.playerId = sender.id;
    if (SERVER_ONLY_INPUT_EVENTS.includes(msg.event?.type)) {
      console.log(`[${this.timestep}] Dropping ${msg.event.type} event sent by client ${sender.id}`);
      return false;
    }
    if (!this.game.landers.some(l => l.id === sender.id)) {
      return false;
    }
    if (this.game.wonPlayer) {
      // The round is over and the world is frozen; rewinding for late inputs
      // would only make landers jump.
      return false;
    }
    // We can only apply an input as far back as our oldest snapshot. If the
    // input is older than that (or implausibly far in the future), apply it
    // now instead of dropping it, and tell every client the time we used.
    const oldest = this.oldestSnapshotTime ?? this.timestep;
    if (!Number.isFinite(msg.time) || msg.time < oldest || msg.time > this.timestep + MAX_INPUT_LEAD_STEPS) {
      console.log(`[${this.timestep}] Restamping input from ${msg.time} to ${this.timestep}`);
      msg.time = this.timestep;
    }
    return true;
  }

  private getLastPlayerInputTimesteps() {
    const record: Record<string, number[]> = {};
    for (const lander of this.game.landers) {
      const playerInputs = this.playerInputs.filter(x => x.playerId === lander.id && x.time <= this.timestep);
      const lastPlayerInputs = playerInputs.slice(playerInputs.length - 100);
      record[lander.id] = lastPlayerInputs.map(x => x.time);
    }
    return record;
  }

  protected reset() {
    super.reset();
    clearTimeout(this.resetTimer);
    this.resetTimer = undefined;
    this.resetTimestamp = undefined;
    this.resetCause = undefined;
    this.inputQueue.splice(0, this.inputQueue.length);
  }

  dispose() {
    clearInterval(this.intervalId);
    this.intervalId = undefined;
    clearTimeout(this.resetTimer);
    this.resetTimer = undefined;
    this.resetTimestamp = undefined;
    this.game.world.free();
  }

  private scheduleReset(callback: () => void, delay: number) {
    clearTimeout(this.resetTimer);
    this.resetTimer = setTimeout(callback, delay);
  }

  private resetGame(gameOptions: GameOptions, resetOptions: ResetOptions) {
    const prevGame = this.game;
    const newGame = LanderGameState.createNew({
      options: gameOptions,
      moon: resetOptions.preserveMap ? prevGame.moon : undefined
    });
    this.game = newGame;

    // Add existing players, preserving color
    for (const lander of prevGame.landers) {
      // only keep landers that are still connected
      if (this.viewerIds.includes(lander.id)) {
        this.addPlayer({
          id: lander.id,
          name: lander.name,
          color: lander.color
        });
        if (resetOptions.preserveScores && prevGame.playerWins[lander.id] != null) {
          newGame.playerWins[lander.id] = prevGame.playerWins[lander.id];
        }
      }
    }
    // The old world lives in wasm memory, which is not garbage collected.
    prevGame.world.free();
    this.reset();
    // Snapshot the starting state so inputs stamped at step 0 can be rewound to.
    this.saveSnapshot();
    this.broadcast(this.makeResetMessage());
  }

  onConnect(conn: Connection) {
    this.viewerIds.push(conn.id);
    conn.send(PACKR.pack({
      type: "init",
      payload: this.game.serializeFull(),
      time: this.timestep
    }));
    if (this.resetTimestamp != null && this.resetCause) {
      this.send(conn, this.makeResetPendingMessage(this.resetCause, this.resetTimestamp));
    }
    this.maybeStart();
  }

  onDisconnect(conn: Connection) {
    // The same player id can briefly have two connections while reconnecting,
    // so only remove one entry.
    const index = this.viewerIds.indexOf(conn.id);
    if (index >= 0) {
      this.viewerIds.splice(index, 1);
    }
    if (!this.viewerIds.includes(conn.id) && this.game.landers.some(l => l.id === conn.id)) {
      // Remove the player's lander rather than leave it drifting with its
      // controls stuck. Their score is kept in case they come back.
      this.applyServerEvent(conn.id, { type: "left", playerId: conn.id });
      this.broadcast(this.makePartialMessage());
    }
    this.maybeStop();
  }

  timerStep() {
    this.shouldImmediatelyBroadcastSync = false;

    this.processInputQueue();

    super.timerStep();

    // If the game is still ongoing...
    if (!this.resetTimestamp) {
      // Check if anyone has won
      if (!this.game.wonPlayer) {
        // if any lander has successfully landed, that lander wins
        for (const lander of this.game.landers) {
          if (lander.isAlive()) {
            const pad = this.game.isSafelyLanded(lander);
            if (pad) {
              this.game.wonPlayer = {
                playerId: lander.id,
                reason: "landed",
                landedStats: {
                  vx: lander.body.linvel().x,
                  vy: lander.body.linvel().y,
                  rotation: lander.rotation,
                }
              };
              this.game.addWins(lander.id, LANDING_PAD_STATS[pad.type].multiplier);
            }
          }
        }
      }

      if (!this.game.wonPlayer) {
        // if any lander is the last one standing, that lander wins
        const controlledLanders = this.game.landers.filter(l => this.viewerIds.includes(l.id));
        const aliveLanders = controlledLanders.filter(l => l.isAlive());
        if (controlledLanders.length > 1 && aliveLanders.length === 1) {
          this.game.wonPlayer = {
            playerId: aliveLanders[0].id,
            reason: "last-lander"
          };
          this.game.addWins(aliveLanders[0].id, 1);
        }
      }

      // Restart the game if there's a winner, or if every lander is dead
      const allPlayersDead = this.game.landers.length > 0 && this.game.landers.every(l => !l.isAlive());
      if (this.game.wonPlayer || allPlayersDead) {
        const waitTime = 1000 * END_GAME_WAIT;
        this.resetTimestamp = new Date().getTime() + waitTime;
        this.resetCause = this.game.wonPlayer ? "won" : "dead";
        // Send the final positions before the result, so that clients show
        // the round ending the way the server decided it (e.g. the winner
        // actually sitting on the pad).
        this.broadcast(this.makePartialMessage());
        this.broadcast(this.makeMetaMessage());
        this.broadcast(this.makeResetPendingMessage(this.resetCause, this.resetTimestamp));
        this.scheduleReset(() => {
          if (this.resetTimestamp != undefined) {
            this.resetGame(this.game.options, { preserveMap: false, preserveScores: true});
          }
        }, waitTime);
      }
    }

    // Send partial state update every second
    if (this.timestep % PARTIAL_SYNC_FREQ === 0 || this.shouldImmediatelyBroadcastSync) {
      if (this.shouldImmediatelyBroadcastSync) {
        console.log(`[${this.timestep}] Immediate broadcast`);
      }
      this.broadcast(this.makePartialMessage());
    }

    // Garbage collect snapshots every minute
    if (this.timestep % SERVER_SNAPSHOT_GC_FREQ === 0) {
      this.garbageCollect(this.timestep - SERVER_SNAPSHOT_GC_FREQ);
    }

    this.shouldImmediatelyBroadcastSync = false;
  }

  protected postStepOne() {
    super.postStepOne();
    if (this.game.maybeRemoveObjects()) {
      this.shouldImmediatelyBroadcastSync = true;
    }
  }

  private broadcast(msg: ServerMessage) {
    this.room.broadcast(PACKR.pack(msg));
    if (msg.type === "partial") {
      this.lastSyncTimestep = this.timestep;
    }
  }

  private processInputQueue() {
    const msgs = sortBy(this.inputQueue, m => m.time);
    this.inputQueue.splice(0, this.inputQueue.length);

    for (const msg of msgs) {
      this.savePlayerEvent(msg);
    }

    // Rewind to the earliest input in the past and replay; inputs at the
    // current step or later are applied when we get there.
    const fromTime = msgs[0]?.time;
    if (fromTime != null && fromTime < this.timestep) {
      if (!this.restoreApplyReplay(fromTime, () => 0)) {
        console.log(`[${this.timestep}] Could not rewind to ${fromTime}; inputs before ${this.oldestSnapshotTime} are lost`);
      }
    }
  }

  private send(conn: Connection, msg: ServerMessage) {
    conn.send(PACKR.pack(msg));
  }

  protected applyPlayerInput(playerId: string, event: GameInputEvent): void {
    super.applyPlayerInput(playerId, event);
    if (event.type === "fire-rocket" || event.type === "joined") {
      this.shouldImmediatelyBroadcastSync = true;
    }
    if (this.timestep < this.lastSyncTimestep) {
      console.log(`[${this.timestep}] Applied user input from before last sync (${this.lastSyncTimestep})! Immediately correct history`);
      this.shouldImmediatelyBroadcastSync = true;
    }
  }

  private makePartialMessage() {
    return {
      type: "partial",
      time: this.timestep,
      gameId: this.game.id,
      payload: this.game.serializePartial(),
      lastPlayerInputTimesteps: this.getLastPlayerInputTimesteps(),
    } as const;
  }

  private makeMetaMessage() {
    return {
      type: "meta",
      time: this.timestep,
      gameId: this.game.id,
      payload: this.game.serializeMeta()
    } as const;
  }

  private makeResetMessage() {
    return {
      type: "reset",
      paylod: this.game.serializeFull(),
      gameId: this.game.id,
      time: this.timestep
    } as const;
  }

  private makeResetPendingMessage(
    cause: ResetPendingMessage["cause"],
    resetTimestamp: number
  ) {
    return {
      type: "reset-pending",
      time: this.timestep,
      gameId: this.game.id,
      cause,
      resetTimestamp
    } as const;
  }

  private maybeStart() {
    if (this.intervalId == null && this.viewerIds.length > 0) {
      this.intervalId = setInterval(() => {
        this.timerStep();
      }, 1000 / STEPS_PER_SECOND);
    }
  }

  private maybeStop() {
    if (this.intervalId != null && this.viewerIds.length === 0) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }
}

/** How far ahead of the server a client's input timestamp may plausibly be. */
const MAX_INPUT_LEAD_STEPS = STEPS_PER_SECOND * 2;
