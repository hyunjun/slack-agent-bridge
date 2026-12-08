/**
 * The WebSocket under the Discord gateway client, behind the small interface the client is handed:
 * open an address, send text, close with a code, end it at once, and be told when it is open, of
 * every text frame, when it is over and when something went wrong.
 *
 * `openSocket` is that interface on the package "ws", and not on the WebSocket of Node itself,
 * because Node's own cannot end a connection. It can only begin to close one, and while the peer
 * does not complete the close the connection stays open, and keeps the process alive, for as long
 * as the peer likes. test/contract/discord-gateway.test.ts holds the rows a socket has to pass.
 *
 * What holds for a socket opened here:
 *
 * - `openSocket` throws for what is no address of a WebSocket. No event is reported before it
 *   has returned.
 * - `onClose` is called once, when the connection is over, whatever ended it; that includes a
 *   connection that was never made. Its code is the close code of the peer, 1005 for a close
 *   without one and 1006 for a connection that ended without a close. Nothing is reported after
 *   it, and nothing at all after `end()`.
 * - `onError` is told what went wrong in a word that holds nothing of what was sent: the code of
 *   the system's error, or the status an attempt to open was refused with. An error with nobody
 *   listening does not end the process.
 * - A redirect is not followed: the address was judged by whoever opened the socket, the one it
 *   leads to was not.
 * - Only text frames are reported; a binary frame is dropped. A frame may be large: one megabyte
 *   is reported whole (the limit is the 100 MiB of the package).
 * - Neither the compression of the WebSocket protocol nor a subprotocol is asked for.
 * - Nothing is written to standard output or standard error.
 */

import { WebSocket } from 'ws';

/** What a socket reports. Only `onText` and `onClose` have to be there. */
export type SocketEvents = {
  /** The connection is open: the handshake of the WebSocket protocol is done. */
  onOpen?(): void;
  /** A text frame arrived. */
  onText(text: string): void;
  /** The connection is over. Called once, and last. */
  onClose(code: number): void;
  /** Something went wrong; `onClose` follows when it ended the connection. */
  onError?(what: string): void;
};

/** One connection, or the attempt to make one. No call throws once the connection is over. */
export type GatewaySocket = {
  /** Send a text frame. Throws while the connection is not open yet. */
  send(text: string): void;
  /** Begin to close with this code: 1000, or a code from 3000 to 4999. `onClose` follows when the peer completes it. */
  close(code: number): void;
  /** End the connection at once, without a close: the peer sees it cut. Nothing is reported afterwards. */
  end(): void;
};

/** Opens a socket to an address. The address is used as it is. */
export type OpenSocket = (address: string, events: SocketEvents) => GatewaySocket;

/** A code as the system and the package name their errors: capital letters, digits and underscores. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** What the package says when the answer to an attempt to open was no upgrade. */
const REFUSED_UPGRADE = /^Unexpected server response: (\d{3})$/;

/**
 * An error of a socket in a word for the log: its code when it has one of the usual shape, the
 * status when an attempt to open was refused with one, else `error`. Nothing else of the error's
 * own text is passed on, because nobody has promised what it holds.
 */
export function describeSocketError(error: Error): string {
  const code: unknown = (error as { code?: unknown }).code;
  if (typeof code === 'string' && ERROR_CODE.test(code)) return code;
  const status = REFUSED_UPGRADE.exec(error.message)?.[1];
  return status === undefined ? 'error' : `HTTP ${status}`;
}

/** A socket of the package "ws". */
export const openSocket: OpenSocket = (address, events) => {
  const socket = new WebSocket(address, { perMessageDeflate: false, followRedirects: false });
  /** True once `end()` was called: nothing is reported any more. */
  let over = false;
  socket.on('open', () => events.onOpen?.());
  // The package hands a text frame over as one buffer.
  socket.on('message', (data, isBinary) => {
    if (!over && !isBinary) events.onText((data as Buffer).toString('utf8'));
  });
  // The package throws an error that has no listener, which would end the process: this one stays.
  socket.on('error', (error) => {
    if (!over) events.onError?.(describeSocketError(error));
  });
  socket.on('close', (code) => {
    if (!over) events.onClose(code);
  });
  return {
    send(text) {
      socket.send(text);
    },
    close(code) {
      socket.close(code);
    },
    end() {
      over = true;
      socket.terminate();
    },
  };
};
