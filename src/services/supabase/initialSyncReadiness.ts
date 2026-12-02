export type InitialSyncPhase =
  | 'idle' | 'syncing' | 'synced' | 'pending' | 'error'
  | 'offline' | 'unconfigured' | 'unauthenticated' | 'no_workspace';

export interface InitialSyncReadinessInput {
  isCoreDataHydrated: boolean;
  isWorkspaceResolved: boolean;
  isConfigured: boolean;
  isOffline: boolean;
  workspaceId: string;
  syncWorkspaceId: string;
  syncPhase: InitialSyncPhase;
}

/** Gate the Gantt until local hydration and the first verified workspace sync settle. */
export function isInitialSyncReady(input: InitialSyncReadinessInput): boolean {
  if (!input.isCoreDataHydrated || !input.isWorkspaceResolved) return false;
  if (!input.isConfigured || input.isOffline) return true;
  if (!input.workspaceId.trim()) return input.syncPhase === 'unauthenticated';
  if (input.syncWorkspaceId !== input.workspaceId) return false;
  return input.syncPhase === 'synced';
}

export interface EstablishmentReferenceInput {
  profileId: string;
  profileName: string;
  selectedEstablishmentId: string | 'all';
  establishments: readonly { id: string; name: string }[];
  allowLocalOnly: boolean;
}

/**
 * A named profile is not sufficient by itself: online mode must resolve it to
 * an actual establishment row in the active workspace. Local-only/offline mode
 * keeps the documented offline-first exception, but still rejects draft/blank
 * profiles and an explicit selection that points elsewhere.
 */
export function hasRealNamedEstablishment(input: EstablishmentReferenceInput): boolean {
  const profileId = input.profileId.trim();
  const profileName = input.profileName.trim();
  if (!profileId || profileId === 'establishment-draft' || !profileName) return false;

  const selectedId = input.selectedEstablishmentId.trim();
  if (selectedId !== 'all' && selectedId !== profileId) return false;

  if (input.allowLocalOnly) return true;
  return input.establishments.some(
    (establishment) => establishment.id.trim() === profileId && establishment.name.trim().length > 0,
  );
}
