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

/**
 * Pure domain SolidJS context for the v0.10.0 dual state-machine WorkstationStore.
 * Provided once at the application root (`App.tsx`) using `createWorkstationStore()`
 * from `apps/web/src/app/composition/workstation.ts`, keeping `ui/**` strictly
 * decoupled from `app`, `runtime`, and `platform`.
 */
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
