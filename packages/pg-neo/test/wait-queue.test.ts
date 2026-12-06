import { describe, expect, it } from 'vitest'
import { WaitQueue } from '../src/wait-queue.js'

describe('WaitQueue O(1)', () => {
  it('enqueues and dequeues in FIFO order and handles empty queue', () => {
    const q = new WaitQueue<string>()
    expect(q.size).toBe(0)
    expect(q.dequeue()).toBeUndefined()

    const n1 = q.enqueue('a')
    q.enqueue('b')
    q.enqueue('c')
    expect(q.size).toBe(3)
    expect(n1.active).toBe(true)

    expect(q.dequeue()).toBe('a')
    expect(n1.active).toBe(false)
    expect(q.dequeue()).toBe('b')
    expect(q.dequeue()).toBe('c')
    expect(q.dequeue()).toBeUndefined()
    expect(q.size).toBe(0)
  })

  it('removes head, middle, and tail nodes in O(1) idempotently', () => {
    const q = new WaitQueue<number>()
    const n1 = q.enqueue(1)
    const n2 = q.enqueue(2)
    const n3 = q.enqueue(3)
    const n4 = q.enqueue(4)

    // Remove middle
    expect(q.remove(n2)).toBe(true)
    expect(q.remove(n2)).toBe(false)
    expect(q.size).toBe(3)

    // Remove head
    expect(q.remove(n1)).toBe(true)
    expect(q.size).toBe(2)

    // Remove tail
    expect(q.remove(n4)).toBe(true)
    expect(q.size).toBe(1)

    expect(q.dequeue()).toBe(3)
    expect(q.remove(n3)).toBe(false)
    expect(q.size).toBe(0)
  })

  it('clears all active items and returns them in order', () => {
    const q = new WaitQueue<string>()
    const n1 = q.enqueue('x')
    const n2 = q.enqueue('y')
    expect(q.clear()).toEqual(['x', 'y'])
    expect(q.size).toBe(0)
    expect(n1.active).toBe(false)
    expect(n2.active).toBe(false)
    expect(q.dequeue()).toBeUndefined()
  })
})
