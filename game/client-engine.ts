import { ChatMessage, ClientMessage, GameInputEvent, PartialSyncMessage, PlayerInputMessage, ResetOptions, ResetPendingMessage, SERVER_ONLY_INPUT_EVENTS, ServerMessage } from "@/messages";
import PartySocket from "partysocket";
import { GameOptions, LanderGameState } from "./game-state";
import { BaseLanderEngine, GameSnapshot } from "./engine";
import { CLIENT_SNAPSHOT_FREQ, CLIENT_SNAPSHOT_GC_FREQ, STEPS_PER_SECOND } from "./constants";
import { computed, makeObservable, observable, runInAction } from "mobx";
import { KeyboardController } from "./controls";
import pull from "lodash/pull";
import { sortBy } from "lodash";
import { PlayerSettings } from "@/components/dialogs";

export class ClientLanderEngine extends BaseLanderEngine {
  private lastSyncTimestep: number;
  public controller: KeyboardController;
  public resetPending: ResetPendingMessage | undefined;
  private chatListeners: ((msg: ChatMessage) => void)[] = [];
  private messageQueue: (PartialSyncMessage | PlayerInputMessage)[] = [];
  private localInputsQueue: PlayerInputMessage[] = [];
  constructor(
    state: LanderGameState,
    private socket: PartySocket,
    initialTimeStep: number,
  ) {
    super(state, CLIENT_SNAPSHOT_FREQ);
    this.timestep = initialTimeStep;
    this.initialTimeStep = initialTimeStep;
    this.lastSyncTimestep = initialTimeStep;
    this.controller = new KeyboardController(this);
    this.resetPending = undefined;
    // Snapshot the initial state so inputs stamped at this step can be rewound to.
    this.saveSnapshot();
    makeObservable(this, {
      selfLander: computed,
      timestep: observable,
      resetPending: observable,
    });
  }

  private sendMessage(msg: ClientMessage) {
    console.log(`[${this.timestep}] SENDING: ${msg.type} @ ${msg.time}: ${msg.type === "input" ? JSON.stringify(msg.event) : ""}`)
    this.socket.send(JSON.stringify(msg));
  }

  processLocalInput(event: GameInputEvent) {
    const lander = this.selfLander;
    if (lander) {
      const msg = {
        type: "input",
        time: this.timestep,
        playerId: this.playerId,
        gameId: this.game.id,
        event
      } as const;
      this.localInputsQueue.push(msg);
    }
  }

  handleMessage(msg: ServerMessage) {
    runInAction(() => {
      if (msg.gameId !== this.game.id && msg.type !== "reset") {
        if (msg.type === "partial") {
          msg.payload.world.free();
        }
        return;
      }
      console.log(`[${this.timestep}] GOT MESSAGE ${msg.type} @ ${msg.time}`, msg);
      if (msg.type === "partial") {
        if (this.game.wonPlayer) {
          // The round is over; keep showing how it ended
          msg.payload.world.free();
        } else {
          this.messageQueue.push(msg);
        }
      } else if (msg.type === "input") {
        // We can ignore control events from ourselves, as we've already applied
        // those locally. Events the server creates about us (like a name
        // change) still need to be applied.
        if (msg.playerId !== this.playerId || SERVER_ONLY_INPUT_EVENTS.includes(msg.event.type)) {
          this.messageQueue.push(msg);
        }
      } else if (msg.type === "init") {
        // handled before engine creation
      } else if (msg.type === "reset") {
        this.reset();
        this.game.mergeFull(msg.paylod);
        this.initialTimeStep = this.timestep = this.lastSyncTimestep = msg.time;
        this.saveSnapshot();
      } else if (msg.type === "meta") {
        this.game.mergeMeta(msg.payload);
      } else if (msg.type === "reset-pending") {
        this.resetPending = msg;
      } else if (msg.type === "reset-cancelled") {
        this.resetPending = undefined;
      } else if (msg.type === "chat") {
        this.chatListeners.forEach(l => l(msg));
      }
    });
  }

  protected reset() {
    super.reset();
    this.controller.reset();
    this.freeSyncWorlds(this.messageQueue);
    this.messageQueue.splice(0, this.messageQueue.length);
    // Inputs made before the reset belong to the previous game
    this.localInputsQueue.splice(0, this.localInputsQueue.length);
    this.resetPending = undefined;
  }

  /** Each partial sync message carries a deserialized wasm World that must be freed. */
  private freeSyncWorlds(messages: (PartialSyncMessage | PlayerInputMessage)[]) {
    for (const msg of messages) {
      if (msg.type === "partial") {
        msg.payload.world.free();
      }
    }
  }

  timerStep() {
    const start = performance.now();
    runInAction(() => {
      this.processLocalInputsQueue();
      this.processMessageQueue();

      // If there are player inputs from the future, apply them now
      // before we step
      // this.applyPlayerInputsAt(m => m.time === this.timestep && m.playerId !== this.playerId);
  
      super.timerStep();
  
      // Garbage collect snapshots
      if (this.timestep % CLIENT_SNAPSHOT_GC_FREQ === 0) {
        this.garbageCollect(this.lastSyncTimestep);
      }
    });
    if ((globalThis as any).LOG_STEP_TIMES) {
      console.log(`[${this.timestep}] TIMESTEP ${performance.now() - start}ms\n=====`);
    }
  }

  private processMessageQueue() {
    const curTime = this.timestep;
    const messages = sortBy(this.messageQueue, m => m.time);

    // Clear the message queue
    this.messageQueue.splice(0, messages.length);

    // first, look for a sync message that we can apply; it will have to
    // be one that we don't outright know is wrong.

    const lastSyncMsg = messages.findLast((m): m is PartialSyncMessage => m.type === "partial");
    if (lastSyncMsg) {
      // We only care about the last sync message, as a previous sync message would
      // be superceded by this one anyway

      // Suppose this sync message reflects the server's state at time 100.
      // But we see that the server last saw an input from us at time 90, and that
      // we have another input at time 95 that the server has not seen yet (due to
      // network issues, etc). In that case, the server's idea of our location will
      // differ from our own, and if we apply this sync, it will be very jarring.
      // So instead, we will wait until we see a server's sync message that incorporates
      // all known inputs from us.
      //
      // This is kind of dangerous as we may end up lagging significantly behind the
      // server, if the server is consistently behind in processing our inputs. But the
      // alternative is to have jarring effects where our lander would jump and and forth.
      //
      // Note also that we are only checking for ourself, not other players. This just
      // makes it easier for this check to pass; it means other players may still "jump"
      // and we ourselves may also still "jump" if we are in contact with other players.
      // But, there's not much we can do there, as we also can't trust that we ourselves
      // have an accurate view of the inputs from other players.
      //
      // A sync at time S is the server's state at the *start* of step S, so our
      // inputs at S itself are replayed on top of it either way; only inputs
      // before S matter. Inputs before our last accepted sync were already
      // checked. And inputs older than MAX_INPUT_DELAY_STEPS before S should
      // have reached the server long ago; if it still has not seen one, it never
      // will (or it re-timed it), so waiting longer would only leave us stuck
      // rejecting every sync.
      const knownTimes = lastSyncMsg.lastPlayerInputTimesteps[this.playerId] ?? [];
      const known = new Set(knownTimes);
      // The server sends at most 100 recent timesteps; we can't judge older ones.
      const truncatedBefore = knownTimes.length >= 100 ? knownTimes[0] : -Infinity;
      const checkFrom = Math.max(this.lastSyncTimestep, lastSyncMsg.time - MAX_INPUT_DELAY_STEPS, truncatedBefore);
      const unseenInputs = this.playerInputs.filter(x =>
        x.playerId === this.playerId &&
        !SERVER_ONLY_INPUT_EVENTS.includes(x.event.type) &&
        x.time >= checkFrom &&
        x.time < lastSyncMsg.time &&
        !known.has(x.time)
      );
      if (unseenInputs.length > 0) {
        console.log(`[${this.timestep}] STALE partial sync! Server at ${lastSyncMsg.time} only saw [${knownTimes.join(", ")}] since last sync, but we have [${unseenInputs.map(x => x.time).join(", ")}]`);
      } else if (lastSyncMsg.time < this.lastSyncTimestep) {
        console.log(`[${this.timestep}] Ignoring sync from ${lastSyncMsg.time}, older than last sync ${this.lastSyncTimestep}`);
      } else {
        console.log(`[${this.timestep}] Applying sync from ${lastSyncMsg.time}`);
        // Restore to that snapshot
        const syncSnapshot = {
          time: lastSyncMsg.time,
          snapshot: {
            ...lastSyncMsg.payload,
            world: lastSyncMsg.payload.world.takeSnapshot()
          }
        };
        this.restoreSnapshot(syncSnapshot);
        this.insertSnapshot(syncSnapshot);
        this.lastSyncTimestep = lastSyncMsg.time;
      }
    }
    // The snapshot above copied what it needed; release the wasm worlds.
    this.freeSyncWorlds(messages);

    const playerInputs = messages.filter((m): m is PlayerInputMessage => m.type === "input");

    // Save all the player inputs
    for (const msg of playerInputs) {
      this.savePlayerEvent(msg);
    }

    // Now replay player inputs and bring us back to current time. What time should we start from?
    // We should start from the playerInput message with the minimum time...  but we can also
    // ignore events from before lastSyncTimestep, because those inputs should've been
    // already incorporated when we applied the last sync.
    const fromTime = Math.max(this.lastSyncTimestep, playerInputs[0]?.time ?? 0);
    if (fromTime != 0 && playerInputs.some(x => x.time >= fromTime)) {
      this.restoreSnapshotTo(fromTime);
    }

    // Now, we just have to replay to the current time, which will also apply the player
    // inputs along the way. One wrinkle is that the lastSyncMsg.time may be in the future!
    // In that case, we will also go ahead and catch up to the future.
    this.replayTo(Math.max(curTime, lastSyncMsg?.time ?? 0));
  }

  private processLocalInputsQueue() {
    let msgs = sortBy(this.localInputsQueue, m => m.time).filter(m => m.gameId === this.game.id);
    this.localInputsQueue.splice(0, this.localInputsQueue.length);

    // only keep the last joystick event
    const lastJoystickIndex = msgs.findLastIndex(m => m.event.type === "joystick");
    msgs = msgs.filter((m, i) => m.event.type !== "joystick" || i === lastJoystickIndex);
    for (const msg of msgs) {
      this.savePlayerEvent(msg);
      this.sendMessage(msg);
    }
  }

  protected postStepOne(): void {
    super.postStepOne();
    this.game.maybeRemoveObjects();    
  }

  get playerId() {
    return this.socket.id;
  }

  get isPlaying() {
    return !!this.selfLander;
  }

  get selfLander() {
    return this.game.landers.find(l => l.id === this.socket.id);
  }

  joinGame(opts: PlayerSettings) {
    this.sendMessage({
      type: "join",
      gameId: this.game.id,
      time: this.timestep,
      name: opts.name,
      color: opts.color,
    });
  }

  resetGame(gameOptions: GameOptions, resetOptions: ResetOptions) {
    this.sendMessage({
      type: "request-reset",
      gameId: this.game.id,
      time: this.timestep,
      options: gameOptions,
      resetOptions: resetOptions
    });
  }

  startGame(playerSettings: PlayerSettings, gameOptions: GameOptions) {
    this.sendMessage({
      type: "request-start",
      playerSettings,
      gameId: this.game.id,
      time: this.timestep,
      options: gameOptions,
    });
  }

  cancelResetGame() {
    this.sendMessage({
      type: "cancel-reset",
      gameId: this.game.id,
      time: this.timestep,
    });
  }

  setPlayerSettings(opts: PlayerSettings) {
    this.sendMessage({
      type: "player-info",
      name: opts.name,
      color: opts.color,
      gameId: this.game.id,
      time: this.timestep
    });
  }

  sendChat(opts: { message: string}) {
    this.sendMessage({
      type: "chat",
      gameId: this.game.id,
      time: this.timestep,
      playerId: this.playerId,
      message: opts.message
    });
  }

  addChatListener(listener: (msg: ChatMessage) => void) {
    this.chatListeners.push(listener);
  }

  removeChatListener(listener: (msg: ChatMessage) => void) {
    pull(this.chatListeners, listener);
  }
}

/**
 * How long, in steps, one of our inputs may take to reach the server before we
 * stop waiting for a sync that includes it.
 */
const MAX_INPUT_DELAY_STEPS = STEPS_PER_SECOND * 2;
