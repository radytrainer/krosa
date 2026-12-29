import { BadRequestException, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';

/** A list of what is left, not recursion: the depth of a body comes from the request. */
function hasNul(input: unknown): boolean {
  const todo = [input];
  while (todo.length > 0) {
    const value = todo.pop();
    if (typeof value === 'string') {
      if (value.includes('\u0000')) return true;
    } else if (Array.isArray(value)) {
      for (const item of value) todo.push(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const [k, v] of Object.entries(value)) todo.push(k, v);
    }
  }
  return false;
}

/** PostgreSQL text cannot hold U+0000, so it is refused for every route before any query runs. */
export class RejectNulPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if (metadata.type !== 'custom' && hasNul(value)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request validation failed',
        details: [{ message: 'Text must not contain a NUL character' }],
      });
    }
    return value;
  }
}
