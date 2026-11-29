import { PhysicsWorkerClient, type PhysicsWorkerClientOptions } from '@fs01/protocol';

export function createPhysicsWorkerClient(options: PhysicsWorkerClientOptions = {}): PhysicsWorkerClient {
  const worker = new Worker(new URL('./workers/physics.worker.ts', import.meta.url), { type: 'module' });
  return new PhysicsWorkerClient(worker, options);
}
