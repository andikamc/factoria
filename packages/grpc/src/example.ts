/**
 * A sample service, written without protoc: the `FileDescriptorProto` of this schema is embedded
 * as base64 and turned into descriptors by the `@bufbuild/protobuf` v2 runtime.
 *
 * ```proto
 * syntax = "proto3";
 * package factoria.example.v1;
 * message GreetRequest { string name = 1; }
 * message GreetResponse { string greeting = 1; }
 * service GreetService { rpc Greet(GreetRequest) returns (GreetResponse); }
 * ```
 */
import type { Message } from '@bufbuild/protobuf'
import { fileDesc, messageDesc, serviceDesc } from '@bufbuild/protobuf/codegenv2'
import type { GenMessage, GenService } from '@bufbuild/protobuf/codegenv2'

const file = fileDesc(
  'Ch9mYWN0b3JpYS9leGFtcGxlL3YxL2dyZWV0LnByb3RvEhNmYWN0b3JpYS5leGFtcGxlLnYxIiIKDEdyZWV0UmVxdWVzdBISCgRuYW1lGAEgASgJUgRuYW1lIisKDUdyZWV0UmVzcG9uc2USGgoIZ3JlZXRpbmcYASABKAlSCGdyZWV0aW5nMl4KDEdyZWV0U2VydmljZRJOCgVHcmVldBIhLmZhY3RvcmlhLmV4YW1wbGUudjEuR3JlZXRSZXF1ZXN0GiIuZmFjdG9yaWEuZXhhbXBsZS52MS5HcmVldFJlc3BvbnNlYgZwcm90bzM=',
)

export type GreetRequest = Message<'factoria.example.v1.GreetRequest'> & { name: string }
export type GreetResponse = Message<'factoria.example.v1.GreetResponse'> & { greeting: string }

export const GreetRequestSchema: GenMessage<GreetRequest> = messageDesc(file, 0)
export const GreetResponseSchema: GenMessage<GreetResponse> = messageDesc(file, 1)

/** `factoria.example.v1.GreetService` with one unary method, `Greet`. */
export const GreetService: GenService<{
  greet: { methodKind: 'unary'; input: typeof GreetRequestSchema; output: typeof GreetResponseSchema }
}> = serviceDesc(file, 0)
