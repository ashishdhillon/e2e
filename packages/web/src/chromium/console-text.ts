/**
 * The text of a console call, and where it was made, and an exception
 * nothing caught as a `pageError` event, from what the DevTools protocol
 * reports them with.
 */

import type { Protocol } from 'devtools-protocol';
import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';

/** A console call's arguments as one line, the way a terminal would print them. */
export function consoleText(args: readonly Protocol.Runtime.RemoteObject[]): string {
  return args.map(argumentText).join(' ');
}

/** Formats a primitive, stack, or object preview without evaluating page code. */
function argumentText(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === 'symbol') return arg.description ?? 'Symbol()';
  if (arg.type === 'string') return String(arg.value);
  if (arg.type === 'undefined') return 'undefined';
  if (arg.type !== 'object' && arg.type !== 'function') return String(arg.value);
  if (arg.subtype === 'null') return 'null';
  // An error prints as its stack does; a plain object or array as the preview the protocol sends with it.
  if (arg.subtype === 'error' || arg.preview === undefined) return arg.description ?? arg.type;
  return previewText(arg.preview);
}

/** Formats the properties V8 included in the preview. */
function previewText(preview: Protocol.Runtime.ObjectPreview): string {
  const more = preview.overflow ? ', …' : '';
  if (preview.subtype === 'array') return `[${preview.properties.map(propertyText).join(', ')}${more}]`;
  return `{${preview.properties.map((property) => `${property.name}: ${propertyText(property)}`).join(', ')}${more}}`;
}

/**
 * A preview's value, or `…` where V8 shortened it: past 100 characters it
 * keeps a string's first 50 and last 49 around `…`, and a description's
 * first 99 and `…`. A secret is redacted only where its whole value
 * appears, so a part of one never reaches the log.
 */
function propertyText({ value, type }: Protocol.Runtime.PropertyPreview): string {
  if (value === undefined) return type;
  return value.length === 100 && (value[50] === '…' || value[99] === '…') ? '…' : value;
}

/** A console call's type (`log`, `warning`, `trace`) as a `console` event's level. */
export function levelOf(type: string): LogLevel {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning') return 'warning';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'info';
}

/** A line or column counted from 1, from the protocol's count from 0; undefined for the `-1` of a frame with no position. */
function position(fromZero: number): number | undefined {
  return Number.isSafeInteger(fromZero) && fromZero >= 0 ? fromZero + 1 : undefined;
}

/** Where the top frame of a stack is, 1-based as `LogLocation` counts. */
export function locationOf(stackTrace: Protocol.Runtime.StackTrace | undefined): LogLocation | undefined {
  const frame = stackTrace?.callFrames[0];
  if (frame === undefined || frame.url === '') return undefined;
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  return { url: frame.url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

/** An error name at the start of an error's first line, `TypeError` of `TypeError: x is undefined`. */
const ERROR_NAME = /^([A-Za-z_$][\w$]*): /;

/** The whole first line of an error thrown with no message, such as `TypeError` of `throw new TypeError()`. */
const BARE_ERROR_NAME = /^(?:[A-Za-z_$][\w$]*)?Error$/;

/** What V8 puts before an exception's message in the text of one it reports with no exception object. */
const UNCAUGHT = /^Uncaught (?:\(in promise\) )?/;

/**
 * An exception nothing in the page caught, as a `pageError` event: the parts
 * `app.errors` returns, which the trace's line is made of. The protocol describes an `Error` by its
 * stack, which starts with its name and message, or with its name alone
 * when it has no message, and anything else thrown by its value. Some
 * arrive with no exception object, only the line V8 printed
 * (`Uncaught TypeError: x is undefined`) and the frames, as one thrown by a
 * function `screen.evaluate` ran does: those are read into the same shape.
 * The stack is cut from the message where its first frame starts, past
 * any line of the message that reads like a frame.
 */
export function exceptionEvent(details: Protocol.Runtime.ExceptionDetails): Extract<EngineEvent, { type: 'pageError' }> {
  const { exception } = details;
  const printed = details.text.replace(UNCAUGHT, '');
  const described = exception === undefined
    ? [printed, ...(details.stackTrace?.callFrames ?? []).map(frameLine)].join('\n')
    : (exception.description ?? String(exception.value));
  // A thrown value that is no error is its whole text, even one that reads like an error's name or stack.
  const error = exception === undefined || exception.subtype === 'error';
  const lines = described.split('\n');
  // A line of the message may read like a frame, so the frames start only
  // past the message's end: the text V8 printed, or the error's message in
  // the preview, of which V8 keeps the last 49 characters when it shortens
  // it. Where the preview has no message, the first such line starts them.
  const message = exception?.preview?.properties.find((property) => property.name === 'message' && property.type === 'string')?.value;
  const end = exception === undefined ? printed : message?.length === 100 && message[50] === '…' ? message.slice(51) : (message ?? '');
  const frames = error ? lines.findIndex((line, index) => line.startsWith('    at ') && lines.slice(0, index).join('\n').endsWith(end)) : -1;
  const head = frames === -1 ? described : lines.slice(0, frames).join('\n');
  // An error with no message is described by its name alone.
  const bare = error && (head === exception?.className || BARE_ERROR_NAME.test(head));
  // A name of its own, such as `HTTP Error`, comes whole in the preview, where V8 has not shortened it, and the first line starts with it.
  const own = exception?.preview?.properties.find((property) => property.name === 'name')?.value;
  const ownName = own !== undefined && own !== '' && (head === own || head.startsWith(`${own}: `)) ? own : undefined;
  const name = error ? (ownName ?? ERROR_NAME.exec(head)?.[1] ?? (bare ? head : undefined)) : undefined;
  return {
    type: 'pageError',
    error: { name: name ?? '', message: name === undefined ? head : head.slice(name.length + 2), stack: frames === -1 ? '' : described },
  };
}

/** One frame as a V8 stack prints it, counting from 1: `    at load (file:///app/index.js:12:5)`, without a position the protocol did not give. */
function frameLine(frame: Protocol.Runtime.CallFrame): string {
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  const at = `${frame.url}${line === undefined ? '' : `:${line}${column === undefined ? '' : `:${column}`}`}`;
  return frame.functionName === '' ? `    at ${at}` : `    at ${frame.functionName} (${at})`;
}
