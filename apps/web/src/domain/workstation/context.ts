import { createContext, useContext } from 'solid-js';
import type {
  ExcitationTabsController,
  GraphicsSettingsController,
  OscilloscopeStackController,
  PhysicsEpisodeController,
  RigViewportController,
  SetupTabsController,
  TimelineTransportController,
  ViewportObserverController,
  WorkstationStore,
} from './types';

export const WorkstationContext = createContext<WorkstationStore | null>(null);

export function useWorkstation(): WorkstationStore {
  const store = useContext(WorkstationContext);
  if (!store) {
    throw new Error('useWorkstation() must be called inside <WorkstationContext.Provider>');
  }
  return store;
}

export function usePhysicsEpisode(): PhysicsEpisodeController {
  return useWorkstation().physicsEpisode;
}

export function useTimelineTransport(): TimelineTransportController {
  return useWorkstation().transport;
}

export function useViewportObserver(): ViewportObserverController {
  return useWorkstation().viewportObserver;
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

export function useRigViewport(): RigViewportController {
  return useWorkstation().rigViewport;
}

export function useGraphicsSettings(): GraphicsSettingsController {
  return useWorkstation().graphicsSettings;
}
