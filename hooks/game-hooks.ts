import { PARTYKIT_HOST } from "@/env";
import { ClientLanderEngine } from "@/game/client-engine";
import { STEPS_PER_SECOND } from "@/game/constants";
import { LanderGameState } from "@/game/game-state";
import { PACKR } from "@/game/packr";
import { ServerMessage } from "@/messages";
import usePartySocket from "partysocket/react";
import React from "react";

export function useLanderSocket(roomId: string) {
  const [game, setGame] = React.useState<null | LanderGameState>(null);
  const [engine, setEngine] = React.useState<null | ClientLanderEngine>(null);
  // Messages can arrive before React re-renders with a new engine, so the
  // message handler reads the engine from a ref rather than from state.
  const engineRef = React.useRef<null | ClientLanderEngine>(null);
  // Handle messages strictly in the order they arrived, even if decoding a
  // Blob is asynchronous.
  const messageChain = React.useRef<Promise<void>>(Promise.resolve());

  const handleData = (data: ArrayBuffer) => {
    const msg = PACKR.unpack(new Uint8Array(data)) as ServerMessage;
    if (msg.type === "init") {
      const prevEngine = engineRef.current;
      const prevSelf = prevEngine?.selfLander;
      const game = LanderGameState.createFromFull(msg.payload);
      const engine = new ClientLanderEngine(game, socket, msg.time);
      engineRef.current = engine;
      setGame(game);
      setEngine(engine);
      (globalThis as any).ENGINE = engine;

      // If we were playing before a reconnect but the server no longer has
      // our lander (it removes players whose connection dropped), rejoin
      // with the same name and color.
      if (prevSelf && prevSelf.id === socket.id && !game.landers.some(l => l.id === socket.id)) {
        engine.joinGame({ name: prevSelf.name, color: prevSelf.color });
      }
    } else if (engineRef.current) {
      engineRef.current.handleMessage(msg);
    } else {
      console.warn(`Dropping ${msg.type} message that arrived before init`);
    }
  };

  const socket = usePartySocket({
    host: PARTYKIT_HOST,
    room: roomId,
    onMessage(event) {
      const data: ArrayBuffer | Blob = event.data;
      messageChain.current = messageChain.current
        .then(async () => handleData(data instanceof Blob ? await data.arrayBuffer() : data))
        .catch(err => console.error("Failed to handle server message", err));
    }
  });

  React.useEffect(() => {
    // Receive binary messages as ArrayBuffers so they can be handled synchronously
    socket.binaryType = "arraybuffer";
  }, [socket]);

  React.useEffect(() => {
    // A new room means a new socket; forget the old room's engine.
    return () => {
      engineRef.current = null;
    };
  }, [socket]);

  React.useEffect(() => {
    if (game && engine) {
      engine.controller.install();
      const id = setInterval(() => {
        engine.timerStep();
      }, 1000/STEPS_PER_SECOND);
      return () => {
        engine.controller.uninstall();
        clearInterval(id);
      }
    }
  }, [game, engine, socket]);

  return {
    game,
    socket,
    engine
  };
}
