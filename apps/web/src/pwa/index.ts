export {
  isTauriHost,
  readCurrentHostEnvironment,
  shouldRegisterServiceWorker,
  type HostEnvironmentLike,
  type ServiceWorkerGateDecision,
  type ServiceWorkerGateReason,
} from './host';
export {
  ISOLATION_HEADERS,
  hasIsolationHeaders,
  withIsolationHeaders,
} from './headers';
export {
  CACHE_PREFIX,
  SW_ASSETS_PLACEHOLDER,
  SW_VERSION_PLACEHOLDER,
  buildPrecacheManifest,
  canonicalizeCachePathname,
  injectPrecacheManifest,
  isExcludedFromPrecache,
  isRemoteUrl,
  normalizeLocalAssetUrl,
  type PrecacheAssetInput,
  type PrecacheManifest,
} from './precache';
export {
  scheduleDeferredServiceWorkerRegistration,
  type DeferredSwRegistrationHandle,
  type DeferredSwRegistrationOptions,
  type PwaRegistrationSnapshot,
  type PwaRegistrationState,
  type ServiceWorkerRegisterContainerLike,
} from './register';
