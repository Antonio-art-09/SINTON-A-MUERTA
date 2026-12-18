export interface Poolable {
  reset(): void;
  isActive: boolean;
}

export class Pool<T extends Poolable> {
  private readonly factory: () => T;
  private readonly resetFn: (obj: T) => void;
  private readonly available: T[] = [];
  private readonly active: Set<T> = new Set();
  private readonly maxSize: number;
  private created = 0;

  constructor(factory: () => T, resetFn: (obj: T) => void, initialSize = 16, maxSize = 512) {
    this.factory = factory;
    this.resetFn = resetFn;
    this.maxSize = maxSize;
    for (let i = 0; i < initialSize; i++) {
      this.available.push(this.factory());
      this.created++;
    }
  }

  acquire(): T {
    let obj: T;
    if (this.available.length > 0) {
      obj = this.available.pop()!;
    } else if (this.created < this.maxSize) {
      obj = this.factory();
      this.created++;
    } else {
      // Emergency: steal oldest active (should never happen if sized correctly)
      const first = this.active.values().next().value;
      if (first) {
        this.release(first);
        obj = this.available.pop()!;
      } else {
        throw new Error('Pool exhausted');
      }
    }
    obj.isActive = true;
    this.active.add(obj);
    return obj;
  }

  release(obj: T): void {
    if (!this.active.delete(obj)) return;
    this.resetFn(obj);
    obj.isActive = false;
    this.available.push(obj);
  }

  releaseAll(): void {
    for (const obj of this.active) {
      this.resetFn(obj);
      obj.isActive = false;
      this.available.push(obj);
    }
    this.active.clear();
  }

  getActiveCount(): number { return this.active.size; }
  getAvailableCount(): number { return this.available.length; }
  getTotalCreated(): number { return this.created; }

  forEachActive(fn: (obj: T) => void): void {
    for (const obj of this.active) fn(obj);
  }

  clear(): void {
    this.available.length = 0;
    this.active.clear();
    this.created = 0;
  }
}

export class RingBuffer<T> {
  private readonly buffer: T[];
  private readonly capacity: number;
  private writeIndex = 0;
  private readIndex = 0;
  private size = 0;

  constructor(capacity: number, factory: () => T) {
    this.capacity = capacity;
    this.buffer = new Array(capacity);
    for (let i = 0; i < capacity; i++) this.buffer[i] = factory();
  }

  write(value: T): boolean {
    if (this.size === this.capacity) return false;
    this.buffer[this.writeIndex] = value;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    this.size++;
    return true;
  }

  read(): T | undefined {
    if (this.size === 0) return undefined;
    const value = this.buffer[this.readIndex];
    this.readIndex = (this.readIndex + 1) % this.capacity;
    this.size--;
    return value;
  }

  peek(offset = 0): T | undefined {
    if (offset >= this.size) return undefined;
    const index = (this.readIndex + offset) % this.capacity;
    return this.buffer[index];
  }

  peekRange(offset: number, length: number, out: T[]): number {
    const readable = Math.min(length, this.size - offset);
    if (readable <= 0) return 0;
    for (let i = 0; i < readable; i++) {
      const idx = (this.readIndex + offset + i) % this.capacity;
      out[i] = this.buffer[idx];
    }
    return readable;
  }

  advanceRead(count: number): number {
    const actual = Math.min(count, this.size);
    this.readIndex = (this.readIndex + actual) % this.capacity;
    this.size -= actual;
    return actual;
  }

  getSize(): number { return this.size; }
  getCapacity(): number { return this.capacity; }
  isEmpty(): boolean { return this.size === 0; }
  isFull(): boolean { return this.size === this.capacity; }
  clear(): void { this.writeIndex = 0; this.readIndex = 0; this.size = 0; }
}

export class Float32RingBuffer {
  private readonly buffer: Float32Array;
  private readonly capacity: number;
  private writeIndex = 0;
  private readIndex = 0;
  private size = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.buffer = new Float32Array(capacity);
  }

  write(data: Float32Array | number[], offset = 0, length?: number): number {
    const len = length ?? (data.length - offset);
    const writable = Math.min(len, this.capacity - this.size);
    if (writable <= 0) return 0;

    const firstChunk = Math.min(writable, this.capacity - this.writeIndex);
    this.buffer.set(data.subarray(offset, offset + firstChunk), this.writeIndex);
    this.writeIndex = (this.writeIndex + firstChunk) % this.capacity;

    if (firstChunk < writable) {
      this.buffer.set(data.subarray(offset + firstChunk, offset + writable), this.writeIndex);
      this.writeIndex = (this.writeIndex + (writable - firstChunk)) % this.capacity;
    }

    this.size += writable;
    return writable;
  }

  read(out: Float32Array, length: number): number {
    const readable = Math.min(length, this.size);
    if (readable <= 0) return 0;

    const firstChunk = Math.min(readable, this.capacity - this.readIndex);
    out.set(this.buffer.subarray(this.readIndex, this.readIndex + firstChunk));
    this.readIndex = (this.readIndex + firstChunk) % this.capacity;

    if (firstChunk < readable) {
      out.set(this.buffer.subarray(this.readIndex, this.readIndex + (readable - firstChunk)), firstChunk);
      this.readIndex = (this.readIndex + (readable - firstChunk)) % this.capacity;
    }

    this.size -= readable;
    return readable;
  }

  peek(out: Float32Array, offset: number, length: number): number {
    const readable = Math.min(length, this.size - offset);
    if (readable <= 0) return 0;

    const startIdx = (this.readIndex + offset) % this.capacity;
    const firstChunk = Math.min(readable, this.capacity - startIdx);
    out.set(this.buffer.subarray(startIdx, startIdx + firstChunk));

    if (firstChunk < readable) {
      out.set(this.buffer.subarray(0, readable - firstChunk), firstChunk);
    }

    return readable;
  }

  getSize(): number { return this.size; }
  getCapacity(): number { return this.capacity; }
  isEmpty(): boolean { return this.size === 0; }
  availableRead(): number { return this.size; }
  availableWrite(): number { return this.capacity - this.size; }
  clear(): void { this.writeIndex = 0; this.readIndex = 0; this.size = 0; }
}