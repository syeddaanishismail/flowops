export interface StorageHealth {
  check(): Promise<void>;
}
