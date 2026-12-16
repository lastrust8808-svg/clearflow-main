import { requestSecureEmailCode, confirmSecureEmailCode, revokeSecureSession } from '../services/secureEmailSession.service';
import { isGoogleServerSession, exchangeGoogleDriveCode, restoreGoogleServerSession, logoutGoogleServerSession, googleRestoreSuppressed, setGoogleRestoreSuppressed, type GoogleServerSession } from '../services/googleSession.service';
import { setStorageAccessToken } from '../services/storageSession.service';
import React, { createContext, useState, useEffect, useCallback, ReactNode, useRef } from 'react';
import { AppData, Entity, User } from '../types/app.models';
import type { WealthMandateProfile } from '../types/app.models';
import type { CoreDataBundle } from '../types/core';
import { userDataService } from '../services/user-data.service';
import { getDocumentFile } from '../services/documentVault.service';
import { googleDriveService } from '../services/google-drive.service';
import type {
  LocalAuthChallenge,
  LocalAuthContactType,
} from '../services/localAuth.service';
import {
  authenticateLocalPassword,
  buildReferralCode,
  findLocalAccountByGoogleEmail,
  getOrCreateDevOperatorAccount,
  saveLocalAuthAppData,
  startLocalAuthChallenge,
  upsertLocalBackupAccount,
  updateLocalAccountCredentials,
  verifyLocalAuthChallenge,
} from '../services/localAuth.service';
import {
  loadAccountAppData,
  saveAccountAppData,
} from '../services/accountPersistence.service';
import { deliverVerificationCode } from '../services/authVerification.service';
import { recordClearFlowAgreementDeposit } from '../services/clearflowInternalLedger.service';
import { getApiBaseUrl, getGoogleClientId } from '../services/runtimeConfig.service';
import {
  applyClearFlowRetentionRecords,
  CLEARFLOW_TERMS_VERSION,
  clearStoredMembershipDraft,
  enrichAppDataFromMembershipDraft,
  hasClearFlowRetentionPackage,
} from '../services/membershipDraft.service';

declare const google: any;

const debounce = (func: (...args: any[]) => void, delay: number) => {
  let timeoutId: ReturnType<typeof setTimeout>;
  return (...args: any[]) => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => func(...args), delay);
  };
};

export type AuthStatus = 'unauthenticated' | 'pending-gsi' | 'pending-drive-check' | 'pending-profile-setup' | 'pending-verification' | 'authenticated';
export type SavingStatus = 'idle' | 'saving' | 'saved' | 'error';

interface AuthState {
  appData: AppData | null;
  token: string | null;
  apiAccessToken: string | null;
  googleSessionExpiresAt?: number;
  driveAccessExpiresAt?: number;
  localAccountId: string | null;
  status: AuthStatus;
  gsiUser: { name: string, email: string } | null;
  pendingCredentialAuth: LocalAuthChallenge | null;
  pendingGoogleMode?: 'new' | 'existing' | 'returning' | null;
  authMessage?: string | null;
}

interface AuthContextType {
  isInitialized: boolean;
  isConfigured: boolean;
  hasDriveAccess: boolean;
  currentUser: User | null;
  lastKnownGoogleUser: { name: string; email: string } | null;
  authStatus: AuthStatus;
  savingStatus: SavingStatus;
  appData: AppData | null;
  pendingCredentialAuth: LocalAuthChallenge | null;
  authMessage: string | null;
  startGoogleSignIn: (mode?: 'new' | 'existing' | 'returning') => Promise<{ success: boolean; error?: string }>;
  renderGoogleButton: (elementId: string) => void;
  mockLogin: (name: string, email: string) => void;
  startCredentialAuth: (input: {
    contactType: LocalAuthContactType;
    contactValue: string;
    name?: string;
  }) => Promise<{ success: boolean; error?: string }>;
  verifyCredentialAuth: (input: {
    code: string;
    userHandle?: string;
    password?: string;
  }) => Promise<{ success: boolean; error?: string }>;
  signInWithPassword: (input: {
    identifier: string;
    password: string;
  }) => Promise<{ success: boolean; error?: string }>;
  cancelCredentialAuth: () => void;
  isLocalCredentialFlow: boolean;
  updateUser: (user: User) => void;
  updateEntities: (entities: Entity[]) => void;
  updateCoreDataSnapshot: (snapshot: CoreDataBundle) => void;
  routeDocumentToDrive: (input: {
    sourceFileId: string;
    fileName: string;
    entityId?: string;
    targetGoogleEmail?: string;
  }) => Promise<{ success: boolean; fileId?: string; error?: string }>;
  updateBackupAccess: (input: {
    userHandle?: string;
    password?: string;
    preferredContactType?: 'email' | 'phone';
  }) => Promise<{ success: boolean; error?: string }>;
  completeProfileSetup: (
    name: string,
    email?: string,
    phone?: string,
    userHandle?: string,
    password?: string,
    acceptedTerms?: boolean,
    signerName?: string,
    wealthMandate?: WealthMandateProfile,
    onboardingConsents?: {
      privacy: boolean;
      security: boolean;
      eSign: boolean;
      authority: boolean;
      membershipCommitment: boolean;
    }
  ) => void;
  completeVerification: () => void;
  logout: () => void;
  requestDriveAccess: () => void | Promise<void>;
  continueGoogleOnboardingFallback: () => void;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

const LAST_GOOGLE_USER_STORAGE_KEY = 'clearflow-last-google-user-v1';
const TERMS_ACCEPTANCE_INDEX_STORAGE_KEY = 'clearflow-terms-acceptance-index-v1';

interface StoredTermsAcceptance {
  acceptedAt: string;
  signerName?: string;
  termsVersion?: string;
}

function loadReferralCodeFromLocation() {
  try {
    const url = new URL(window.location.href);
    return url.searchParams.get('ref')?.trim().toUpperCase() || undefined;
  } catch {
    return undefined;
  }
}

function buildGoogleDurableAccountId(email?: string | null) {
  const normalized = email?.trim().toLowerCase();
  return normalized ? `google:${normalized}` : null;
}

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [state, setState] = useState<AuthState>({
    status: 'unauthenticated',
    appData: null,
    token: null,
    apiAccessToken: null,
    localAccountId: null,
    gsiUser: null,
    pendingCredentialAuth: null,
    pendingGoogleMode: null,
    authMessage: null,
  });
  const [isInitialized, setIsInitialized] = useState(false);
  const [isConfigured] = useState(() => {
    return Boolean(getGoogleClientId());
  });
  const [savingStatus, setSavingStatus] = useState<SavingStatus>('idle');
  const [lastKnownGoogleUser, setLastKnownGoogleUser] = useState<{
    name: string;
    email: string;
  } | null>(() => {
    try {
      const raw = window.localStorage.getItem(LAST_GOOGLE_USER_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as { name: string; email: string }) : null;
    } catch {
      return null;
    }
  });
  const [storedTermsAcceptanceIndex, setStoredTermsAcceptanceIndex] = useState<
    Record<string, StoredTermsAcceptance>
  >(() => {
    try {
      const raw = window.localStorage.getItem(TERMS_ACCEPTANCE_INDEX_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as Record<string, StoredTermsAcceptance>) : {};
    } catch {
      return {};
    }
  });
  const initialDataLoaded = useRef(false);
  const googleAttemptRef = useRef(0);
  const googleCallbackPendingRef = useRef(false);
  const driveReconnectRef = useRef<symbol | null>(null);
  const googleScriptPromiseRef = useRef<Promise<void> | null>(null);
  const clearflowLedgerDepositSyncRef = useRef(false);
  const GOOGLE_DRIVE_SCOPE =
    'openid email profile https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/drive.file';

  const normalizeIdentityEmail = useCallback((email?: string | null) => email?.trim().toLowerCase() || '', []);

  const hasAcceptedClearFlowTerms = useCallback(
    (appData: AppData | null | undefined) => Boolean(appData?.user.clearflowTermsAcceptedAt),
    []
  );

  const getGoogleWorkspaceStatus = useCallback(
    (
      appData: AppData,
      _identity?: { email?: string | null; name?: string | null }
    ): AuthStatus => {
      if (hasAcceptedClearFlowTerms(appData) && hasClearFlowRetentionPackage(appData)) {
        return 'authenticated';
      }

      return 'pending-profile-setup';
    },
    [hasAcceptedClearFlowTerms]
  );

  const canBypassProfileSetupForGoogleIdentity = useCallback(
    (_identity?: { email?: string | null; name?: string | null }, appData?: AppData | null) => {
      return Boolean(
        appData &&
        hasAcceptedClearFlowTerms(appData) &&
        hasClearFlowRetentionPackage(appData)
      );
    },
    [hasAcceptedClearFlowTerms]
  );

  const persistStoredTermsAcceptance = useCallback(
    (email: string | undefined, acceptance: StoredTermsAcceptance) => {
      const normalizedEmail = normalizeIdentityEmail(email);
      if (!normalizedEmail || !acceptance.acceptedAt) {
        return;
      }

      setStoredTermsAcceptanceIndex((current) => {
        const existing = current[normalizedEmail];
        if (
          existing?.acceptedAt === acceptance.acceptedAt &&
          existing?.signerName === acceptance.signerName &&
          existing?.termsVersion === acceptance.termsVersion
        ) {
          return current;
        }

        const next = {
          ...current,
          [normalizedEmail]: acceptance,
        };

        try {
          window.localStorage.setItem(
            TERMS_ACCEPTANCE_INDEX_STORAGE_KEY,
            JSON.stringify(next)
          );
        } catch {
          // ignore local storage errors
        }

        return next;
      });
    },
    [normalizeIdentityEmail]
  );

  const mergeStoredTermsAcceptance = useCallback(
    (
      appData: AppData,
      identity?: { email?: string | null; name?: string | null }
    ): AppData => {
      if (
        appData.user.clearflowTermsAcceptedAt ||
        !appData.coreDataSnapshot
      ) {
        return appData;
      }

      const normalizedEmail =
        normalizeIdentityEmail(identity?.email) ||
        normalizeIdentityEmail(appData.user.email);
      const storedAcceptance = normalizedEmail
        ? storedTermsAcceptanceIndex[normalizedEmail]
        : null;

      if (!storedAcceptance?.acceptedAt) {
        return appData;
      }

      return {
        ...appData,
        user: {
          ...appData.user,
          email: appData.user.email || identity?.email || undefined,
          name: appData.user.name || identity?.name || appData.user.name,
          clearflowTermsAcceptedAt: storedAcceptance.acceptedAt,
          clearflowTermsSignerName:
            appData.user.clearflowTermsSignerName ||
            storedAcceptance.signerName ||
            identity?.name ||
            appData.user.name,
          clearflowTermsVersion:
            appData.user.clearflowTermsVersion ||
            storedAcceptance.termsVersion ||
            CLEARFLOW_TERMS_VERSION,
        },
      };
    },
    [normalizeIdentityEmail, storedTermsAcceptanceIndex]
  );

  const buildProvisionalGoogleUser = useCallback(
    (identity?: { name: string; email: string } | null): User | null => {
      if (!identity?.email) {
        return null;
      }

      return {
        id: buildGoogleDurableAccountId(identity.email) || crypto.randomUUID(),
        name: identity.name || identity.email,
        email: identity.email,
        isVerified: false,
        primaryContactType: 'google',
      };
    },
    []
  );
  
  const hydrateGoogleAccessSession = useCallback((
    accessToken: string,
    session: GoogleServerSession,
    driveExpiresIn: number | null | undefined,
    profile?: { name?: string; email?: string | null }
  ) => {
    const email = session.user.email.trim().toLowerCase();
    const accountId = buildGoogleDurableAccountId(email)!;
    setStorageAccessToken(session.token, accountId);
    setGoogleRestoreSuppressed(false);
    userDataService.setActiveUserEmail(email);
    initialDataLoaded.current = false;
    const provisionalUser: User = {
      id: accountId,
      name: profile?.name || email,
      email,
      isVerified: false,
      primaryContactType: 'google',
    };

    setState((current) => ({
      ...current,
      token: session.token,
      googleSessionExpiresAt: Date.now() + session.expiresIn * 1000,
      apiAccessToken: accessToken,
      driveAccessExpiresAt: Date.now() + (typeof driveExpiresIn === 'number' && driveExpiresIn > 0 ? driveExpiresIn : 3600) * 1000,
      localAccountId: accountId,
      status: 'pending-drive-check',
      gsiUser: { name: provisionalUser.name, email },
      // Never reuse the previous identity's provisional or workspace data.
      appData: { user: provisionalUser, entities: [] },
    }));
  }, []);

  const exchangeGoogleAuthorizationCode = useCallback(async (code: string) => {
    const response = await fetch(`${getApiBaseUrl()}/api/auth/google/exchange`, {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        code,
        redirectUri: window.location.origin,
      }),
    });

    const payload = await response.json().catch(() => null);

    if (!response.ok || !payload?.success) {
      throw new Error(
        payload?.error || 'Google authorization exchange failed.'
      );
    }

    if (!isGoogleServerSession(payload.session) ||
        payload.session.user.email.trim().toLowerCase() !== payload.profile?.email?.trim().toLowerCase()) {
      throw new Error('Server did not establish a verified Google session.');
    }

    return payload as {
      success: true;
      auth: {
        accessToken: string;
        expiresIn?: number | null;
        scope?: string | null;
        tokenType?: string | null;
      };
      profile?: {
        email?: string;
        name?: string;
      };
      session: GoogleServerSession;
    };
  }, []);

  const handleAuthorizationCodeResponse = useCallback((response: any) => {
    if (!googleCallbackPendingRef.current) return;
    googleCallbackPendingRef.current = false;
    const attempt = googleAttemptRef.current;
    const fail = () => {
      if (attempt !== googleAttemptRef.current) return;
      setStorageAccessToken(null);
      setState((current) => ({
        ...current, status: 'unauthenticated', gsiUser: null, token: null,
        apiAccessToken: null, localAccountId: null, appData: null,
        googleSessionExpiresAt: undefined, pendingGoogleMode: null,
        authMessage: 'Google authorization failed. Please reconnect your Google account.',
      }));
    };
    if (response.error || !response.code) {
      fail();
      return;
    }

    void exchangeGoogleAuthorizationCode(response.code)
      .then(async (payload) => {
        const verification = await fetch(`${getApiBaseUrl()}/api/auth/session/me`, {
          headers: { Authorization: `Bearer ${payload.session.token}` }, cache: 'no-store',
        });
        const result = await verification.json();
        if (!verification.ok || !result.success || result.user?.id !== payload.session.user.id ||
            result.user.email?.trim().toLowerCase() !== payload.session.user.email.trim().toLowerCase()) {
          throw new Error('Backend Google session verification failed.');
        }
        if (attempt !== googleAttemptRef.current) {
          // A cancelled callback must not reopen the workspace.
          await revokeSecureSession(payload.session.token);
          return;
        }
        hydrateGoogleAccessSession(payload.auth.accessToken, payload.session, payload.auth.expiresIn, payload.profile);
      })
      .catch(fail);
  }, [exchangeGoogleAuthorizationCode, hydrateGoogleAccessSession]);

  const debouncedSave = useCallback(debounce(async (token: string, data: AppData, attempt: number) => {
    if (!token || !data || attempt !== googleAttemptRef.current) return;
    try {
      const googleDurableAccountId = buildGoogleDurableAccountId(data.user.email);
      if (!googleDurableAccountId) throw new Error('Verified account identifier required for workspace storage.');
      await saveAccountAppData(googleDurableAccountId, data);
      if (attempt !== googleAttemptRef.current) return;
      await userDataService.saveUserData(token, data);
      setSavingStatus('saved');
      setTimeout(() => setSavingStatus('idle'), 2500); // Show 'saved' for 2.5s
    } catch (err) {
      console.error("Failed to save data to Google Drive:", err);
      setSavingStatus('error');
    }
  }, 1500), []);

  useEffect(() => {
    // This effect is the central auto-save trigger.
    // It runs ONLY when appData changes.
    
    // Condition 1: Don't save if not in a valid, authenticated state.
    if (state.status !== 'authenticated' || !state.appData) {
      return;
    }
    
    // Condition 2: Don't save the very first time data is loaded from Drive.
    if (!initialDataLoaded.current) {
      initialDataLoaded.current = true;
      // Freshly verified local accounts must persist their initial workspace too.
      if (!state.localAccountId?.startsWith('local:')) return;
    }

    // If conditions pass, it means a user has made a change.
    setSavingStatus('saving');
    if (state.apiAccessToken && state.localAccountId?.startsWith('google:')) {
      debouncedSave(state.apiAccessToken, state.appData, googleAttemptRef.current);
    }

    if (state.localAccountId && (!state.apiAccessToken || state.localAccountId.startsWith('local:'))) {
      try {
        if (state.localAccountId.startsWith('local:')) saveLocalAuthAppData(state.localAccountId, state.appData);
        void saveAccountAppData(state.localAccountId, state.appData)
          .then(() => {
            setSavingStatus('saved');
            setTimeout(() => setSavingStatus('idle'), 2500);
          })
          .catch((error) => {
            console.error('Failed to persist local account data to server.', error);
            setSavingStatus('error');
          });
      } catch (err) {
        console.error('Failed to save local user data:', err);
        setSavingStatus('error');
      }
    }

  }, [state.appData, state.apiAccessToken, state.localAccountId, state.status, debouncedSave]);

  useEffect(() => {
    if (
      !state.appData?.user.clearflowTermsAcceptedAt ||
      !state.appData.coreDataSnapshot
    ) {
      return;
    }

    if (hasClearFlowRetentionPackage(state.appData)) {
      return;
    }

    setState((current) => {
      if (
        !current.appData?.user.clearflowTermsAcceptedAt ||
        !current.appData.coreDataSnapshot
      ) {
        return current;
      }

        return {
          ...current,
          appData: applyClearFlowRetentionRecords(current.appData, {
            acceptedAt: current.appData.user.clearflowTermsAcceptedAt,
            termsVersion:
              current.appData.user.clearflowTermsVersion || CLEARFLOW_TERMS_VERSION,
            signerName:
              current.appData.user.clearflowTermsSignerName ||
              current.appData.user.name,
            membershipCommitmentAccepted: Boolean(
              current.appData.user.clearflowAgreementReceipt?.consents.membershipCommitment
            ),
          }),
        };
      });
  }, [
    state.appData?.coreDataSnapshot,
    state.appData?.user.clearflowRetainedRecordDocumentId,
    state.appData?.user.clearflowTermsAcceptedAt,
    state.appData?.user.clearflowTermsDocumentId,
    state.appData?.user.clearflowTermsVersion,
  ]);

  useEffect(() => {
    if (
      !state.appData?.user.clearflowTermsAcceptedAt ||
      !state.appData.user.clearflowTermsDocumentId ||
      !state.appData.user.clearflowRetainedRecordDocumentId ||
      !state.appData.user.clearflowAgreementValueDocumentId ||
      !state.appData.user.clearflowAgreementReceipt?.consents.membershipCommitment ||
      (state.appData.user.clearflowInternalLedgerStatus === 'recorded' &&
        Boolean(state.appData.user.clearflowInternalLedgerDepositReferenceValue)) ||
      state.appData.user.clearflowInternalLedgerStatus === 'error' ||
      clearflowLedgerDepositSyncRef.current
    ) {
      return;
    }

    clearflowLedgerDepositSyncRef.current = true;
    const primaryEntityId =
      state.appData.entities[0]?.id ?? state.appData.coreDataSnapshot?.entities[0]?.id;

    void recordClearFlowAgreementDeposit({
      depositId: `dep-clearflow-terms-${state.appData.user.id}`,
      userId: state.appData.user.id,
      userEmail: state.appData.user.email,
      signerName: state.appData.user.clearflowTermsSignerName || state.appData.user.name,
      entityId: primaryEntityId,
      termsDocumentId: state.appData.user.clearflowTermsDocumentId,
      retainedRecordDocumentId: state.appData.user.clearflowRetainedRecordDocumentId,
      contractValueDocumentId: state.appData.user.clearflowAgreementValueDocumentId,
      termsAcceptedAt: state.appData.user.clearflowTermsAcceptedAt,
      monthlyFee:
        state.appData.user.clearflowAgreementReceipt?.monthlyFee || 150,
      termMonths:
        state.appData.user.clearflowAgreementReceipt?.termMonths || 12,
    })
      .then((response) => {
        setState((current) => {
          if (!current.appData) {
            return current;
          }

          return {
            ...current,
            appData: {
              ...current.appData,
              user: {
                ...current.appData.user,
                clearflowInternalLedgerDepositId: response.result.depositId,
                clearflowInternalLedgerDepositedAt: response.result.recordedAt,
                clearflowInternalLedgerStatus: response.result.status,
                clearflowInternalLedgerDepositReferenceValue:
                  response.result.annualizedContractReferenceValue,
                clearflowInternalLedgerDepositMonthlyFee:
                  response.result.monthlyFee,
                clearflowInternalLedgerDepositTermMonths:
                  response.result.termMonths,
                clearflowInternalLedgerDepositPoolEligibility:
                  response.result.poolEligibility,
              },
            },
          };
        });
      })
      .catch((error) => {
        console.warn('Failed to record ClearFlow internal ledger deposit.', error);
        setState((current) => {
          if (!current.appData) {
            return current;
          }

          return {
            ...current,
            appData: {
              ...current.appData,
              user: {
                ...current.appData.user,
                clearflowInternalLedgerStatus: 'error',
              },
            },
          };
        });
      })
      .finally(() => {
        clearflowLedgerDepositSyncRef.current = false;
      });
  }, [
    state.appData?.coreDataSnapshot,
    state.appData?.entities,
    state.appData?.user.clearflowInternalLedgerStatus,
    state.appData?.user.clearflowInternalLedgerDepositReferenceValue,
    state.appData?.user.clearflowRetainedRecordDocumentId,
    state.appData?.user.clearflowAgreementValueDocumentId,
    state.appData?.user.clearflowAgreementReceipt?.monthlyFee,
    state.appData?.user.clearflowAgreementReceipt?.termMonths,
    state.appData?.user.clearflowAgreementReceipt?.consents.membershipCommitment,
    state.appData?.user.clearflowTermsAcceptedAt,
    state.appData?.user.clearflowTermsDocumentId,
    state.appData?.user.clearflowTermsSignerName,
    state.appData?.user.email,
    state.appData?.user.id,
    state.appData?.user.name,
  ]);
  
  useEffect(() => {
    if (!state.appData?.user.clearflowTermsAcceptedAt) {
      return;
    }

    persistStoredTermsAcceptance(state.appData.user.email, {
      acceptedAt: state.appData.user.clearflowTermsAcceptedAt,
      signerName: state.appData.user.clearflowTermsSignerName,
      termsVersion: state.appData.user.clearflowTermsVersion || CLEARFLOW_TERMS_VERSION,
    });
  }, [
    persistStoredTermsAcceptance,
    state.appData?.user.clearflowTermsAcceptedAt,
    state.appData?.user.clearflowTermsSignerName,
    state.appData?.user.clearflowTermsVersion,
    state.appData?.user.email,
  ]);

  useEffect(() => {
    if (state.status !== 'pending-drive-check' || !state.apiAccessToken || !state.gsiUser ||
        !state.token?.startsWith('cfg_')) return;
    const identity = state.gsiUser;
    const accountId = buildGoogleDurableAccountId(identity.email)!;
    const sessionToken = state.token;
    const driveToken = state.apiAccessToken;
    const attempt = googleAttemptRef.current;
    let cancelled = false;
    const active = () => !cancelled && attempt === googleAttemptRef.current;
    const fail = (message: string) => {
      if (!active()) return;
      googleAttemptRef.current++;
      setStorageAccessToken(null);
      setState(current => current.token !== sessionToken ? current : ({
        ...current, status: 'unauthenticated', token: null, apiAccessToken: null,
        localAccountId: null, appData: null, gsiUser: null, pendingGoogleMode: null,
        googleSessionExpiresAt: undefined, authMessage: message,
      }));
    };

    const checkWorkspace = async () => {
      try {
        // Durable storage is authoritative. Never overwrite it with a stale
        // Drive backup, and never interpret a failed read as account absence.
        let data = await loadAccountAppData(accountId);
        if (!active()) return;
        if (!data) {
          data = await userDataService.loadUserData(driveToken, identity.email);
          if (!active()) return;
          if (data) {
            // Import only a verified matching legacy Drive workspace, and wait
            // for durable write acknowledgement before opening the workspace.
            await saveAccountAppData(accountId, data);
            if (!active()) return;
          }
        }
        if (data) {
          if (data.user.email?.trim().toLowerCase() !== identity.email.trim().toLowerCase()) {
            throw new Error('Workspace identity mismatch.');
          }
          const restored = data;
          setState(current => current.token !== sessionToken ? current : ({
            ...current, status: getGoogleWorkspaceStatus(restored, identity),
            appData: restored, localAccountId: accountId, gsiUser: null,
            pendingGoogleMode: null, authMessage: null,
          }));
        } else if (state.pendingGoogleMode === 'new') {
          setState(current => current.token !== sessionToken ? current : ({
            ...current, status: 'pending-profile-setup',
            appData: { user: { id: accountId, ...identity, isVerified: false,
              primaryContactType: 'google' }, entities: [] },
            localAccountId: accountId, gsiUser: null, pendingGoogleMode: null, authMessage: null,
          }));
        } else {
          fail('No verified durable or Google Drive workspace was found. Existing account recovery is required.');
        }
      } catch {
        fail('Unable to verify your saved workspace. Please retry; your existing records were not replaced.');
      }
    };
    // Allow a cold backend start, but do not silently enroll on a timeout.
    const timeout = window.setTimeout(() => fail('Workspace lookup timed out. Please retry.'), 30000);
    void checkWorkspace().finally(() => window.clearTimeout(timeout));
    return () => { cancelled = true; window.clearTimeout(timeout); };
  }, [getGoogleWorkspaceStatus, state.status, state.apiAccessToken, state.gsiUser, state.pendingGoogleMode, state.token]);

  useEffect(() => {
    if (!state.appData?.user.email || state.appData.user.primaryContactType !== 'google') {
      return;
    }

    const nextValue = {
      name: state.appData.user.name || state.appData.user.email,
      email: state.appData.user.email,
    };

    setLastKnownGoogleUser((current) => {
      if (
        current?.email === nextValue.email &&
        current?.name === nextValue.name
      ) {
        return current;
      }

      try {
        window.localStorage.setItem(LAST_GOOGLE_USER_STORAGE_KEY, JSON.stringify(nextValue));
      } catch {
        // ignore local storage errors
      }

      return nextValue;
    });
  }, [state.appData?.user.email, state.appData?.user.name, state.appData?.user.primaryContactType]);

  useEffect(() => {
    if (state.status !== 'pending-gsi') return;
    const timeoutId = window.setTimeout(() => {
      googleAttemptRef.current++;
      googleCallbackPendingRef.current = false;
      setStorageAccessToken(null);
      setState(current => current.status !== 'pending-gsi' ? current : ({
        ...current, token: null, apiAccessToken: null, localAccountId: null,
        appData: null, gsiUser: null, googleSessionExpiresAt: undefined,
        status: 'unauthenticated', pendingGoogleMode: null,
        authMessage: 'Google sign-in timed out. Please retry.',
      }));
    }, 30000);
    return () => window.clearTimeout(timeoutId);
  }, [state.status]);

  // Browser hints are for the sign-in UI only. Restore from a validated,
  // HttpOnly-cookie-backed server session and its own durable account.
  useEffect(() => {
    const controller = new AbortController();
    const attempt = googleAttemptRef.current;
    const active = () => !controller.signal.aborted && attempt === googleAttemptRef.current;
    const timeout = window.setTimeout(() => {
      if (!active()) return;
      controller.abort();
      setStorageAccessToken(null);
      setIsInitialized(true);
      setState(current => ({ ...current, authMessage: 'Session restoration timed out. Please sign in.' }));
    }, 30000);
    const restore = async () => {
      try {
        if (googleRestoreSuppressed()) return;
        const session = await restoreGoogleServerSession(controller.signal);
        if (!session || !active()) return;
        const email = session.user.email.trim().toLowerCase();
        const accountId = buildGoogleDurableAccountId(email)!;
        setStorageAccessToken(session.token, accountId);
        const appData = await loadAccountAppData(accountId);
        if (!active()) return;
        // A missing or mismatched durable workspace is not a successful login.
        if (!appData || appData.user.email?.trim().toLowerCase() !== email) {
          throw new Error('Verified workspace unavailable.');
        }
        initialDataLoaded.current = false;
        userDataService.setActiveUserEmail(email);
        setState(current => ({
          ...current, token: session.token, apiAccessToken: null,
          localAccountId: accountId, googleSessionExpiresAt: Date.now() + session.expiresIn * 1000,
          appData, status: getGoogleWorkspaceStatus(appData), authMessage: null,
        }));
      } catch {
        if (!active()) return;
        setStorageAccessToken(null);
        setState(current => ({
          ...current, authMessage: 'The saved session could not restore a verified workspace. Please sign in.',
        }));
      } finally {
        window.clearTimeout(timeout);
        if (active()) setIsInitialized(true);
      }
    };
    void restore();
    return () => { controller.abort(); window.clearTimeout(timeout); };
    // Only on mount; a remembered email or state change cannot trigger a login.
  }, [getGoogleWorkspaceStatus]);

  useEffect(() => {
    if (!state.googleSessionExpiresAt || !state.token?.startsWith('cfg_')) return;
    const expire = () => {
      googleAttemptRef.current++;
      googleCallbackPendingRef.current = false;
      setStorageAccessToken(null);
      setState(current => ({
        ...current, token: null, apiAccessToken: null, localAccountId: null,
        googleSessionExpiresAt: undefined, appData: null, gsiUser: null,
        pendingGoogleMode: null, status: 'unauthenticated',
        authMessage: 'Your ClearFlow session expired. Please sign in again.',
      }));
    };
    const delay = state.googleSessionExpiresAt - Date.now();
    if (delay <= 0) { expire(); return; }
    const timer = window.setTimeout(expire, delay);
    return () => window.clearTimeout(timer);
  }, [state.googleSessionExpiresAt, state.token]);

  useEffect(() => {
    if (!state.apiAccessToken || !state.driveAccessExpiresAt) return;
    const token = state.apiAccessToken;
    const expireDrive = () => setState(current => current.apiAccessToken !== token ? current : ({
      ...current, apiAccessToken: null, driveAccessExpiresAt: undefined,
    }));
    const delay = state.driveAccessExpiresAt - Date.now();
    if (delay <= 0) { expireDrive(); return; }
    const timer = window.setTimeout(expireDrive, delay);
    return () => window.clearTimeout(timer);
  }, [state.apiAccessToken, state.driveAccessExpiresAt]);

  const ensureGoogleClients = useCallback(async () => {
    if (!isConfigured) {
      return false;
    }

    if (typeof google !== 'undefined' && google.accounts?.oauth2) return true;

    if (!googleScriptPromiseRef.current) {
      googleScriptPromiseRef.current = new Promise<void>((resolve, reject) => {
        const existingScript = document.querySelector<HTMLScriptElement>(
          'script[data-clearflow-google="true"]'
        );

        if (existingScript) {
          existingScript.addEventListener('load', () => resolve(), { once: true });
          existingScript.addEventListener(
            'error',
            () => reject(new Error('Google sign-in script failed to load.')),
            { once: true }
          );
          return;
        }

        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.defer = true;
        script.dataset.clearflowGoogle = 'true';
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('Google sign-in script failed to load.'));
        document.head.appendChild(script);
      });
    }

    try {
      await googleScriptPromiseRef.current;
    } catch (error) {
      console.warn('Unable to load Google sign-in script.', error);
      googleScriptPromiseRef.current = null;
      return false;
    }

    return typeof google !== 'undefined' && !!google.accounts?.oauth2;
  }, [isConfigured]);

  const startGoogleSignIn = useCallback(async (mode: 'new' | 'existing' | 'returning' = 'existing') => {
    if (!isConfigured) {
      return { success: false, error: 'Google sign-in is not configured in this environment.' };
    }

    const ready = await ensureGoogleClients();
    if (!ready) {
      return { success: false, error: 'Google sign-in is not ready yet. Try again in a moment.' };
    }

    if (googleCallbackPendingRef.current) return { success: false, error: 'Google sign-in is already in progress.' };
    const attempt = ++googleAttemptRef.current;
    googleCallbackPendingRef.current = true;
    setGoogleRestoreSuppressed(true);
    setStorageAccessToken(null);
    setState((current) => ({
      ...current,
      status: 'pending-gsi',
      token: null, apiAccessToken: null, localAccountId: null, appData: null, googleSessionExpiresAt: undefined,
      gsiUser: null,
      pendingCredentialAuth: null,
      pendingGoogleMode: mode,
      authMessage: null,
    }));

    const callback = (response: any) => {
      if (attempt === googleAttemptRef.current) handleAuthorizationCodeResponse(response);
    };
    try {
      // The code client accepts configuration at initialization, not requestCode.
      // Each popup gets its own callback, so a timed-out popup cannot reopen a
      // different account after the user starts another attempt.
      const client = google.accounts.oauth2.initCodeClient({
        client_id: getGoogleClientId(),
        scope: GOOGLE_DRIVE_SCOPE,
        ux_mode: 'popup',
        include_granted_scopes: true,
        select_account: mode === 'new',
        callback,
        error_callback: () => callback({ error: 'popup_failed' }),
      });
      client.requestCode();
      return { success: true };
    } catch {
      callback({ error: 'popup_failed' });
      return { success: false, error: 'Unable to open Google sign-in. Please retry.' };
    }
  }, [ensureGoogleClients, handleAuthorizationCodeResponse, isConfigured, GOOGLE_DRIVE_SCOPE]);

  const renderGoogleButton = useCallback((elementId: string) => {
    if (!isInitialized || !isConfigured) {
      return;
    }

    void ensureGoogleClients().then((ready) => {
      const target = document.getElementById(elementId);
      if (!ready || !target || typeof google === 'undefined' || !google.accounts) {
        return;
      }

      target.replaceChildren();
      const button = document.createElement('button');
      button.type = 'button';
      button.className =
        'inline-flex w-full items-center justify-center gap-3 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-900 shadow-sm transition hover:border-sky-400 hover:bg-sky-50';
      button.textContent = 'Continue with Google';
      button.onclick = () => {
        void startGoogleSignIn('existing');
      };
      target.appendChild(button);
    });
  }, [ensureGoogleClients, isConfigured, isInitialized, startGoogleSignIn]);

  const mockLogin = (name: string, email: string) => {
    const seededAccount = getOrCreateDevOperatorAccount({ name, email });
    const acceptedAt =
      seededAccount.appData.user.clearflowTermsAcceptedAt || new Date().toISOString();
    const retainedAppData = applyClearFlowRetentionRecords(seededAccount.appData, {
      acceptedAt,
      termsVersion: CLEARFLOW_TERMS_VERSION,
      signerName:
        seededAccount.appData.user.clearflowTermsSignerName || seededAccount.appData.user.name,
    });

    saveLocalAuthAppData(seededAccount.userId, retainedAppData);
    void saveAccountAppData(seededAccount.userId, retainedAppData).catch((error) => {
      console.warn('Failed to persist dev operator workspace to durable storage.', error);
    });

    setState((current) => ({
      ...current,
      appData: retainedAppData,
      token: 'mock-token',
      localAccountId: seededAccount.userId,
      status: 'authenticated',
    }));
  };

  const startCredentialAuth = async (input: {
    contactType: LocalAuthContactType;
    contactValue: string;
    name?: string;
  }) => {
    if (input.contactType !== 'email') {
      return { success: false, error: 'Secure phone verification is not available. Use an email address.' };
    }
    const email = input.contactValue.trim().toLowerCase();
    try {
      await requestSecureEmailCode(email);
      googleAttemptRef.current++;
      googleCallbackPendingRef.current = false;
      setGoogleRestoreSuppressed(true);
      setStorageAccessToken(null);
      setState(current => ({
        ...current,
        pendingCredentialAuth: {
          contactType: 'email',
          contactValue: email,
          maskedTarget: email.replace(/(^.).*(@.*$)/, '$1***$2'),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
          isExistingUser: Boolean(findLocalAccountByGoogleEmail(email)),
          deliveryMode: 'email_sent',
        },
        gsiUser: null, token: null, apiAccessToken: null,
        localAccountId: null, appData: null, status: 'unauthenticated',
      }));
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Email sign-in unavailable.' };
    }
  };

  const verifyCredentialAuth = async (input: {
    code: string;
    userHandle?: string;
    password?: string;
  }) => {
    const challenge = state.pendingCredentialAuth;
    if (!challenge || challenge.contactType !== 'email') {
      return { success: false, error: 'Request a secure email code first.' };
    }
    try {
      const verified = await confirmSecureEmailCode(challenge.contactValue, input.code);
      const accountId = 'local:' + verified.user.id;
      const existing = findLocalAccountByGoogleEmail(verified.user.email);
      const appData: AppData = existing?.appData || {
        user: { id: verified.user.id, name: '', email: verified.user.email, primaryContactType: 'email', isVerified: false },
        entities: [],
      };
      setStorageAccessToken(verified.token, accountId);
      const durable = await loadAccountAppData(accountId);
      const nextData = durable || appData;
      // Copy the verified user's own browser backup only after server identity
      // confirmation. Preserve the original backup until migration is audited.
      if (!durable && existing?.appData) {
        await saveAccountAppData(accountId, existing.appData);
      }
      const nextStatus: AuthStatus = nextData.user.isVerified
        ? 'authenticated' : nextData.user.name ? 'pending-verification' : 'pending-profile-setup';
      setState(current => ({
        ...current, appData: nextData, token: verified.token, apiAccessToken: null,
        localAccountId: accountId, gsiUser: null, pendingCredentialAuth: null, status: nextStatus,
      }));
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Verification failed.' };
    }
  };

  const signInWithPassword = async (_input: {
    identifier: string;
    password: string;
  }) => {
    return {
      success: false,
      error: 'Browser-stored passwords are retired for security. Sign in using a verified email code.',
    };
  };

  const cancelCredentialAuth = () => {
    setState((current) => ({
      ...current,
      pendingCredentialAuth: null,
    }));
  };
  
  const updateUser = (user: User) => {
    if (state.appData) {
        setState(s => ({ ...s, appData: { ...s.appData!, user } }));
    }
  };

  const updateEntities = (entities: Entity[]) => {
    if (state.appData) {
        setState(s => ({ ...s, appData: { ...s.appData!, entities } }));
    }
  };

  const updateCoreDataSnapshot = (snapshot: CoreDataBundle) => {
    if (state.appData) {
      setState((s) => ({
        ...s,
        appData: s.appData ? { ...s.appData, coreDataSnapshot: snapshot } : null,
      }));
    }
  };

  const routeDocumentToDrive = async (input: {
    sourceFileId: string;
    fileName: string;
    entityId?: string;
    targetGoogleEmail?: string;
  }) => {
    if (!state.apiAccessToken) {
      return { success: false, error: 'Google Drive access is not available yet.' };
    }

    const currentGoogleEmail = state.appData?.user.email?.trim().toLowerCase();
    const targetGoogleEmail = input.targetGoogleEmail?.trim().toLowerCase();
    if (targetGoogleEmail && currentGoogleEmail && targetGoogleEmail !== currentGoogleEmail) {
      return {
        success: false,
        error: `Reconnect Google as ${input.targetGoogleEmail} before routing this entity document to Drive.`,
      };
    }

    try {
      const storedFile = await getDocumentFile(input.sourceFileId);
      if (!storedFile) {
        return { success: false, error: 'The source file could not be found in the vault.' };
      }

      const upload = await googleDriveService.uploadBinaryFile(
        state.apiAccessToken,
        input.fileName || storedFile.fileName,
        storedFile.blob,
        storedFile.mimeType,
      );

      return { success: true, fileId: upload.id };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : 'The document could not be routed to Google Drive.',
      };
    }
  };

  const updateBackupAccess = async (input: {
    userHandle?: string;
    password?: string;
    preferredContactType?: 'email' | 'phone';
  }) => {
    if (!state.appData) {
      return { success: false, error: 'No active user session was found.' };
    }

    const nextAppData: AppData = {
      ...state.appData,
      user: {
        ...state.appData.user,
        userHandle: input.userHandle?.trim() || state.appData.user.userHandle,
      },
    };

    try {
      if (state.localAccountId?.startsWith('local:')) {
        await updateLocalAccountCredentials({
          userId: state.localAccountId,
          appData: nextAppData,
          userHandle: input.userHandle,
          password: input.password,
        });
        saveLocalAuthAppData(state.localAccountId, nextAppData);
        void saveAccountAppData(state.localAccountId, nextAppData).catch((error) => {
          console.warn('Failed to mirror backup access settings to durable storage.', error);
        });
        setState((current) => ({
          ...current,
          appData: nextAppData,
        }));
        return { success: true };
      }

      const backupAccountId = await upsertLocalBackupAccount({
        appData: nextAppData,
        preferredContactType: input.preferredContactType,
        userHandle: input.userHandle,
        password: input.password,
      });

      if (!backupAccountId) {
        return {
          success: false,
          error: 'Add an email or phone number first so backup access has a contact path.',
        };
      }

      setState((current) => ({
        ...current,
        appData: nextAppData,
        localAccountId: current.token?.startsWith('cfg_') ? current.localAccountId : backupAccountId,
      }));
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'Backup access could not be updated.',
      };
    }
  };

  const completeProfileSetup = (
    name: string,
    email?: string,
    phone?: string,
    userHandle?: string,
    password?: string,
    acceptedTerms?: boolean,
    signerName?: string,
    wealthMandate?: WealthMandateProfile,
    onboardingConsents?: {
      privacy: boolean;
      security: boolean;
      eSign: boolean;
      authority: boolean;
      membershipCommitment: boolean;
    }
  ) => {
    if (!state.appData) {
      logout();
      return;
    }

    const alreadyAcceptedTerms = Boolean(state.appData.user.clearflowTermsAcceptedAt);
    const explicitNewUserConsentsComplete = Boolean(
      onboardingConsents?.privacy &&
      onboardingConsents?.security &&
      onboardingConsents?.eSign &&
      onboardingConsents?.authority &&
      onboardingConsents?.membershipCommitment
    );
    if (!alreadyAcceptedTerms && (!acceptedTerms || !explicitNewUserConsentsComplete)) {
      console.error(
        'ClearFlow terms, privacy, security, electronic-record, authority, and membership commitment consents must be accepted before a new profile can complete.'
      );
      return;
    }

    const updatedUser = {
      ...state.appData.user,
      name,
      email: state.token?.startsWith('cfg_') ? state.appData.user.email : email || state.appData.user.email,
      phone: phone || state.appData.user.phone,
      userHandle: userHandle || state.appData.user.userHandle,
      referralCode: buildReferralCode({
        ...state.appData.user,
        name,
        email: email || state.appData.user.email,
        userHandle: userHandle || state.appData.user.userHandle,
      }),
      referredByCode:
        state.appData.user.referredByCode ||
        loadReferralCodeFromLocation(),
      isVerified: Boolean(state.token?.startsWith('cfg_') || state.apiAccessToken) || state.appData.user.isVerified,
      primaryContactType: state.appData.user.primaryContactType || (state.apiAccessToken ? 'google' : state.appData.user.primaryContactType),
      wealthMandate:
        wealthMandate ||
        state.appData.user.wealthMandate ||
        undefined,
    };
    const acceptedAt = state.appData.user.clearflowTermsAcceptedAt || new Date().toISOString();
    const enrichedAppData = enrichAppDataFromMembershipDraft({
      ...state.appData,
      user: updatedUser,
    });
    const finalAppData = applyClearFlowRetentionRecords(enrichedAppData, {
      acceptedAt,
      termsVersion: CLEARFLOW_TERMS_VERSION,
      signerName: signerName || state.appData.user.clearflowTermsSignerName || name,
      privacyAcceptedAt:
        state.appData.user.clearflowPrivacyAcceptedAt ||
        (onboardingConsents?.privacy ? acceptedAt : undefined),
      securityAcceptedAt:
        state.appData.user.clearflowSecurityAgreementAcceptedAt ||
        (onboardingConsents?.security ? acceptedAt : undefined),
      eSignAcceptedAt:
        state.appData.user.clearflowESignConsentAcceptedAt ||
        (onboardingConsents?.eSign ? acceptedAt : undefined),
      authorityAcceptedAt:
        state.appData.user.clearflowAuthorityCertificationAcceptedAt ||
        (onboardingConsents?.authority ? acceptedAt : undefined),
      membershipCommitmentAccepted:
        Boolean(
          state.appData.user.clearflowAgreementReceipt?.consents.membershipCommitment
        ) || Boolean(onboardingConsents?.membershipCommitment),
    });
    persistStoredTermsAcceptance(finalAppData.user.email, {
      acceptedAt,
      signerName:
        finalAppData.user.clearflowTermsSignerName ||
        signerName ||
        state.appData.user.clearflowTermsSignerName ||
        name,
      termsVersion:
        finalAppData.user.clearflowTermsVersion || CLEARFLOW_TERMS_VERSION,
    });

    if (state.token?.startsWith('cfg_')) {
      // Complete Google onboarding only after the authenticated workspace is durably saved.
      // Drive and local backup are secondary copies; neither can bypass durable storage.
      initialDataLoaded.current = true;
      userDataService.setActiveUserEmail(finalAppData.user.email);
      void (async () => {
        try {
          const googleDurableAccountId = buildGoogleDurableAccountId(finalAppData.user.email);
          if (!googleDurableAccountId) {
            throw new Error('A verified Google account identifier is required for durable onboarding.');
          }
          await saveAccountAppData(googleDurableAccountId, finalAppData);
          let backupAccountId: string | undefined;
          try {
            backupAccountId = await upsertLocalBackupAccount({
              appData: finalAppData,
              preferredContactType:
                finalAppData.user.primaryContactType === 'phone' ? 'phone' : 'email',
              userHandle,
              password,
            }) || undefined;
          } catch (backupError) {
            console.warn('Google onboarding local backup unavailable.', backupError);
          }
          try {
            if (state.apiAccessToken) await userDataService.saveUserData(state.apiAccessToken, finalAppData);
          } catch (driveError) {
            console.warn('Google Drive secondary backup unavailable.', driveError);
          }
          setState((current) => ({
            ...current,
            appData: finalAppData,
            localAccountId: googleDurableAccountId,
            status: 'authenticated',
          }));
          clearStoredMembershipDraft();
        } catch (error) {
          console.error('Google onboarding not completed: durable storage failed.', error);
          // Retain the draft and profile setup state so the user can retry.
          setState((current) => ({
            ...current,
            appData: finalAppData,
            status: 'pending-profile-setup',
          }));
        }
      })();
    } else if (state.token === 'mock-token') {
      // Dev login flow, no persistence
      setState(s => ({ ...s, appData: finalAppData, status: 'authenticated' }));
    } else if (state.localAccountId) {
      void (async () => {
        try {
          await saveAccountAppData(state.localAccountId!, finalAppData);
          saveLocalAuthAppData(state.localAccountId!, finalAppData);
          try {
            await updateLocalAccountCredentials({
              userId: state.localAccountId!,
              appData: finalAppData,
              userHandle,
              password,
            });
          } catch (error) {
            console.warn('Failed to update secondary local credentials.', error);
          }
          setState((current) => ({
            ...current,
            appData: finalAppData,
            status: 'pending-verification',
          }));
        } catch (error) {
          console.error('Local onboarding not completed: durable storage failed.', error);
          setState((current) => ({
            ...current,
            appData: finalAppData,
            status: 'pending-profile-setup',
          }));
        }
      })();
    } else if (state.token) {
      void (async () => {
        try {
          const backupAccountId = await upsertLocalBackupAccount({
            appData: finalAppData,
            preferredContactType: finalAppData.user.email ? 'email' : 'phone',
          });
          if (!backupAccountId) {
            throw new Error('No durable account identifier could be established.');
          }
          await saveAccountAppData(backupAccountId, finalAppData);
          saveLocalAuthAppData(backupAccountId, finalAppData);
          setState((current) => ({
            ...current,
            appData: finalAppData,
            localAccountId: backupAccountId,
            status: 'authenticated',
          }));
          clearStoredMembershipDraft();
        } catch (error) {
          console.error('Fallback onboarding not completed: durable storage failed.', error);
          setState((current) => ({
            ...current,
            appData: finalAppData,
            status: 'pending-profile-setup',
          }));
        }
      })();
    } else {
      console.error("Incomplete profile setup attempt without access token or mock token.");
      logout();
    }
  };

  const completeVerification = () => {
    if (state.appData?.user) {
        const updatedUser = { ...state.appData.user, isVerified: true };
        const verifiedSnapshot = state.appData.coreDataSnapshot
          ? {
              ...state.appData.coreDataSnapshot,
              entities: state.appData.coreDataSnapshot.entities.map((entity) => ({
                ...entity,
                status: 'active',
              })),
              authorityRecords: state.appData.coreDataSnapshot.authorityRecords.map((record) => ({
                ...record,
                clientAuthorizationStatus: 'active',
              })),
              tokens: state.appData.coreDataSnapshot.tokens.map((token) =>
                token.status === 'issued'
                  ? {
                      ...token,
                      status: 'verified',
                      verifiedAt: new Date().toISOString(),
                      proofReference:
                        token.proofReference ??
                        'Verified during identity and authority onboarding.',
                    }
                  : token
              ),
            }
          : undefined;
        const nextAppData = state.appData
          ? { ...state.appData, user: updatedUser, coreDataSnapshot: verifiedSnapshot }
          : null;

        if (nextAppData && state.localAccountId) {
          saveLocalAuthAppData(state.localAccountId, nextAppData);
          void saveAccountAppData(state.localAccountId, nextAppData).catch((error) => {
            console.warn('Failed to persist verification state to durable storage.', error);
          });
        }

        setState(s => ({
            ...s,
            appData: nextAppData,
            status: 'authenticated',
        }));
        clearStoredMembershipDraft();
    }
  };

  const logout = () => {
    driveReconnectRef.current = null;
    googleAttemptRef.current++;
    googleCallbackPendingRef.current = false;
    setGoogleRestoreSuppressed(true);
    if (state.token?.startsWith('cfg_')) {
      void logoutGoogleServerSession(state.token).catch(error => {
        console.error('Server session revocation did not complete.', error);
        setState(current => current.token ? current : ({ ...current,
          authMessage: 'Signed out locally, but server revocation could not be confirmed. Retry sign-out when connected.',
        }));
      });
    } else if (state.localAccountId?.startsWith('local:') && state.token) {
      void revokeSecureSession(state.token).catch(() => {});
    }
    setStorageAccessToken(null);
    if (typeof google !== 'undefined' && google.accounts) {
      google.accounts.id.disableAutoSelect();
    }
    userDataService.setActiveUserEmail(null);
    userDataService.clearCache();
    initialDataLoaded.current = false;
    setSavingStatus('idle');
    setState({
      token: null,
      apiAccessToken: null,
      localAccountId: null,
      status: 'unauthenticated',
      appData: null,
      gsiUser: null,
      pendingCredentialAuth: null,
      pendingGoogleMode: null,
      authMessage: null,
    });
  };

  const requestDriveAccess = async () => {
    const sessionToken = state.token;
    const email = state.appData?.user.email;
    if (state.status !== 'authenticated' || !sessionToken || !email ||
        (!sessionToken.startsWith('cfg_') && !state.localAccountId?.startsWith('local:'))) {
      setState(current => ({ ...current, authMessage: 'Sign in with a verified email before connecting Google Drive.' }));
      return;
    }
    if (driveReconnectRef.current) return;
    const attempt = googleAttemptRef.current;
    const operation = Symbol('drive-reconnect');
    driveReconnectRef.current = operation;
    const controller = new AbortController();
    const active = () => driveReconnectRef.current === operation && attempt === googleAttemptRef.current;
    const finish = (message?: string, grant?: { accessToken: string; expiresIn: number }) => {
      if (!active()) {
        if (driveReconnectRef.current === operation) driveReconnectRef.current = null;
        window.clearTimeout(timer);
        controller.abort();
        return;
      }
      driveReconnectRef.current = null;
      window.clearTimeout(timer);
      controller.abort();
      setState(current => current.token !== sessionToken || current.status !== 'authenticated' ? current : ({
        ...current,
        ...(grant ? { apiAccessToken: grant.accessToken, driveAccessExpiresAt: Date.now() + grant.expiresIn * 1000 } : {}),
        authMessage: message || null,
      }));
    };
    const timer = window.setTimeout(() => finish('Google Drive connection timed out. Your ClearFlow workspace is still open.'), 60000);
    setState(current => ({ ...current, authMessage: null }));
    try {
      if (!await ensureGoogleClients()) {
        finish('Google Drive sign-in is not available. Your ClearFlow workspace is still open.');
        return;
      }
      if (!active()) return;
      const client = google.accounts.oauth2.initCodeClient({
        client_id: getGoogleClientId(),
        scope: GOOGLE_DRIVE_SCOPE,
        ux_mode: 'popup',
        include_granted_scopes: true,
        login_hint: email,
        callback: (response: any) => {
          if (!active()) return;
          if (response?.error || !response?.code) {
            finish('Google Drive access was not granted. Your ClearFlow workspace is still open.');
            return;
          }
          void exchangeGoogleDriveCode(response.code, sessionToken, email, controller.signal)
            .then(grant => finish(undefined, grant))
            .catch(error => finish(error instanceof Error ? error.message : 'Google Drive connection failed.'));
        },
        error_callback: () => finish('Google Drive connection was cancelled. Your ClearFlow workspace is still open.'),
      });
      client.requestCode();
    } catch {
      finish('Unable to connect Google Drive. Your ClearFlow workspace is still open.');
    }
  };

  const continueGoogleOnboardingFallback = () => {
    // Never use remembered identity or provisional data as proof of login.
    logout();
  };


  const value: AuthContextType = {
    isInitialized,
    isConfigured,
    hasDriveAccess: !!state.apiAccessToken,
    currentUser: state.appData?.user ?? null,
    lastKnownGoogleUser,
    authStatus: state.status,
    savingStatus: savingStatus,
    appData: state.appData,
    pendingCredentialAuth: state.pendingCredentialAuth,
    authMessage: state.authMessage || null,
    startGoogleSignIn,
    renderGoogleButton,
    mockLogin,
    startCredentialAuth,
    verifyCredentialAuth,
    signInWithPassword,
    cancelCredentialAuth,
    isLocalCredentialFlow: Boolean(state.localAccountId?.startsWith('local:')),
    updateUser,
    updateEntities,
    updateCoreDataSnapshot,
    routeDocumentToDrive,
    updateBackupAccess,
    completeProfileSetup,
    completeVerification,
    logout,
    requestDriveAccess,
    continueGoogleOnboardingFallback,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
