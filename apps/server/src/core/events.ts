import type { CatalogStreamEvent, RoomStreamEvent } from '@l2y/shared';

export type RoomEventListener = (event: RoomStreamEvent) => void;
export type CatalogEventListener = (event: CatalogStreamEvent) => void;

export class RoomEventBus {
  private readonly listeners = new Map<string, Set<RoomEventListener>>();
  private readonly catalogListeners = new Set<CatalogEventListener>();

  subscribe(roomId: string, listener: RoomEventListener): () => void {
    let set = this.listeners.get(roomId);
    if (!set) {
      set = new Set();
      this.listeners.set(roomId, set);
    }
    set.add(listener);

    return () => {
      const current = this.listeners.get(roomId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(roomId);
      }
    };
  }

  subscribeCatalog(listener: CatalogEventListener): () => void {
    this.catalogListeners.add(listener);
    return () => {
      this.catalogListeners.delete(listener);
    };
  }

  listenerCount(roomId?: string): number {
    if (roomId !== undefined) {
      return this.listeners.get(roomId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }

  catalogListenerCount(): number {
    return this.catalogListeners.size;
  }

  emitCatalog(event: CatalogStreamEvent): void {
    for (const listener of this.catalogListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one broken stream does not block others
      }
    }
  }

  emit(roomId: string, event: RoomStreamEvent): void {
    const set = this.listeners.get(roomId);
    if (set) {
      for (const listener of set) {
        try {
          listener(event);
        } catch {
          // Isolate subscriber errors so one broken stream does not block others
        }
      }
    }
    if (event.type === 'room_updated') {
      this.emitCatalog({ type: 'room_updated', room: event.room });
    }
  }
}
