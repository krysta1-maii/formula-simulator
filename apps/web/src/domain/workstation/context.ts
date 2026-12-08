import { createContext, useContext } from 'solid-js';
import type {
  CameraController,
  ExcitationTabsController,
  OscilloscopeStackController,
  PhysicsController,
  PlaybackController,
  SceneOverlaysController,
  SetupTabsController,
  ViewportController,
  WorkstationStore,
} from './types';
import type { SweepController } from '../sweep/controller';

export const WorkstationContext = createContext<WorkstationStore | null>(null);

export function useWorkstation(): WorkstationStore {
  const store = useContext(WorkstationContext);
  if (!store) {
    throw new Error('useWorkstation() must be called inside <WorkstationContext.Provider>');
  }
  return store;
}

export function usePhysics(): PhysicsController {
  return useWorkstation().physics;
}

export function usePlayback(): PlaybackController {
  return useWorkstation().playback;
}

export function useCamera(): CameraController {
  return useWorkstation().camera;
}

export function useSceneOverlays(): SceneOverlaysController {
  return useWorkstation().overlays;
}

export function useViewport(): ViewportController {
  return useWorkstation().viewport;
}

export function useSetupTabs(): SetupTabsController {
  return useWorkstation().setupTabs;
}

export function useExcitationTabs(): ExcitationTabsController {
  return useWorkstation().excitationTabs;
}

export function useOscilloscopeStack(): OscilloscopeStackController {
  return useWorkstation().oscilloscopeStack;
}

export function useSweep(): SweepController {
  return useWorkstation().sweep;
}
