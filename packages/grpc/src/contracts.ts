/**
 * Public contracts of `@factoria-js/grpc`.
 */
import type { AddressInfo } from 'node:net'
import type { ConnectRouter, ConnectRouterOptions } from '@connectrpc/connect'

export interface GrpcOptions extends Omit<ConnectRouterOptions, 'grpc' | 'grpcWeb' | 'connect'> {
  /** Register services: `(router) => router.service(GreetService, impl)`. */
  readonly routes: (router: ConnectRouter) => void
  /**
   * Port of the extra cleartext HTTP/2 listener that serves native gRPC (needs trailers, which the
   * Fetch-based HTTP kernel cannot send). `0` picks a free port; leave it out to serve only the
   * Connect protocol and gRPC-Web, on the app's own HTTP port.
   */
  readonly http2Port?: number
  /** Host of the HTTP/2 listener. Default `127.0.0.1`. */
  readonly http2Host?: string
  /** Serve the Connect protocol on the app's HTTP port. Default true. */
  readonly connect?: boolean
  /** Serve gRPC-Web on the app's HTTP port. Default true. */
  readonly grpcWeb?: boolean
}

/** The `'grpc'` container binding. */
export interface GrpcServer {
  /** Paths served on the app's HTTP port, e.g. `/factoria.example.v1.GreetService/Greet`. */
  readonly paths: readonly string[]
  /** Address of the HTTP/2 gRPC listener; `undefined` without `http2Port` or before the app has started. */
  http2Address(): AddressInfo | undefined
}
