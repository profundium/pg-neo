/** Doubly-linked node handle returned by `WaitQueue.enqueue()` for O(1) removal. */
export interface WaitQueueNode<T> {
  readonly value: T
  prev: WaitQueueNode<T> | undefined
  next: WaitQueueNode<T> | undefined
  active: boolean
}

/** O(1) FIFO queue supporting O(1) arbitrary removal on abort or timeout. */
export class WaitQueue<T> {
  private head: WaitQueueNode<T> | undefined = undefined
  private tail: WaitQueueNode<T> | undefined = undefined
  private _size = 0

  get size(): number {
    return this._size
  }

  enqueue(value: T): WaitQueueNode<T> {
    const node: WaitQueueNode<T> = {
      value,
      prev: this.tail,
      next: undefined,
      active: true,
    }
    if (this.tail) {
      this.tail.next = node
    } else {
      this.head = node
    }
    this.tail = node
    this._size++
    return node
  }

  dequeue(): T | undefined {
    const node = this.head
    if (!node) {
      return undefined
    }
    this.head = node.next
    if (this.head) {
      this.head.prev = undefined
    } else {
      this.tail = undefined
    }
    node.prev = undefined
    node.next = undefined
    node.active = false
    this._size--
    return node.value
  }

  remove(node: WaitQueueNode<T>): boolean {
    if (!node.active) {
      return false
    }
    if (node.prev) {
      node.prev.next = node.next
    } else {
      this.head = node.next
    }
    if (node.next) {
      node.next.prev = node.prev
    } else {
      this.tail = node.prev
    }
    node.prev = undefined
    node.next = undefined
    node.active = false
    this._size--
    return true
  }

  clear(): T[] {
    const items: T[] = []
    let cur = this.head
    while (cur) {
      const next = cur.next
      cur.prev = undefined
      cur.next = undefined
      cur.active = false
      items.push(cur.value)
      cur = next
    }
    this.head = undefined
    this.tail = undefined
    this._size = 0
    return items
  }
}
