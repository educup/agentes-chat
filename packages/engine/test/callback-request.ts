import { EventEmitter } from "node:events";
import type { request as httpsRequest } from "node:https";

/** A fresh TLS connection whose handshake can wait, and an observable request write. */
export function callbackRequest(beforeSecure: () => Promise<unknown> = async () => {}) {
  const writes: unknown[] = [];
  const request = ((_options: unknown, answer: (response: unknown) => void) => {
    const req = Object.assign(new EventEmitter(), {
      destroyed: false,
      end(body: unknown) {
        writes.push(body);
        const res = Object.assign(new EventEmitter(), {
          statusCode: 204,
          headers: {},
          pause() {},
          resume() {},
          destroy() {},
        });
        queueMicrotask(() => {
          answer(res);
          res.emit("end");
          req.emit("close");
        });
      },
      destroy(error?: Error) {
        req.destroyed = true;
        if (error) req.emit("error", error);
        req.emit("close");
      },
    });
    const socket = new EventEmitter();
    queueMicrotask(() => {
      req.emit("socket", socket);
      void beforeSecure().then(
        () => {
          if (!req.destroyed) socket.emit("secureConnect");
        },
        (error) => req.destroy(error),
      );
    });
    return req;
  }) as unknown as typeof httpsRequest;
  return { request, writes };
}
