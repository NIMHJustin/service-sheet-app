// Microsoft 365 sign-in. Tokens are only needed when uploading; everything else works signed out.

import { PublicClientApplication, InteractionRequiredAuthError, BrowserAuthError } from '@azure/msal-browser';
import { AUTH } from '../config.js';

let pca = null;
let ready = null;

function redirectUri() {
  return window.location.origin;
}

export function init() {
  if (!ready) {
    pca = new PublicClientApplication({
      auth: {
        clientId: AUTH.clientId,
        authority: 'https://login.microsoftonline.com/' + AUTH.tenantId,
        redirectUri: redirectUri(),
        postLogoutRedirectUri: redirectUri(),
      },
      cache: { cacheLocation: 'localStorage' },
    });
    ready = (async () => {
      await pca.initialize();
      try {
        const res = await pca.handleRedirectPromise();
        if (res?.account) pca.setActiveAccount(res.account);
      } catch (e) {
        console.warn('Sign-in redirect failed', e);
      }
      if (!pca.getActiveAccount()) {
        const all = pca.getAllAccounts();
        if (all.length) pca.setActiveAccount(all[0]);
      }
    })();
  }
  return ready;
}

export function account() {
  return pca?.getActiveAccount() || null;
}

export async function signIn() {
  await init();
  await pca.loginRedirect({ scopes: AUTH.scopes, prompt: 'select_account' });
}

export async function signOut() {
  await init();
  const acc = account();
  await pca.logoutRedirect({ account: acc || undefined });
}

export class SignInNeeded extends Error {
  constructor() {
    super('Sign in to upload');
    this.name = 'SignInNeeded';
  }
}

// Returns an access token, or throws SignInNeeded when the technician has to sign in again
// (for example after more than 24 hours offline).
export async function token() {
  await init();
  const acc = account();
  if (!acc) throw new SignInNeeded();
  try {
    const res = await pca.acquireTokenSilent({ scopes: AUTH.scopes, account: acc });
    return res.accessToken;
  } catch (e) {
    if (e instanceof InteractionRequiredAuthError) throw new SignInNeeded();
    const code = String(e?.errorCode || '');
    // A silent renewal that times out means Microsoft wants the technician to sign in again
    // (the browser blocks the hidden sign-in page), not that the tablet is offline.
    if (/network|post_request_failed|get_request_failed/i.test(code) && !/timed_out/i.test(code)) {
      const off = new Error('No connection to Microsoft');
      off.name = 'Offline';
      throw off;
    }
    if (e instanceof BrowserAuthError) throw new SignInNeeded();
    throw e;
  }
}

// Token for sending the shop "ready to ship" email. Never prompts: if Mail.Send has not been
// granted yet (or the sign-in lapsed), it fails and the upload carries on without the email.
export async function mailToken() {
  await init();
  const acc = account();
  try {
    const res = await pca.acquireTokenSilent({ scopes: AUTH.mailScopes, account: acc });
    return res.accessToken;
  } catch (e) {
    const err = new Error('the app is not yet allowed to send email (Mail.Send permission in Entra)' + (e?.errorCode ? ': ' + e.errorCode : ''));
    err.name = 'MailNotAllowed';
    throw err;
  }
}

// Sign in once more asking for Mail.Send too, so Microsoft can show its consent screen
// (or pick up consent an admin has since granted).
export async function allowMail() {
  await init();
  await pca.acquireTokenRedirect({ scopes: [...AUTH.scopes, ...AUTH.mailScopes], account: account() || undefined });
}

export async function renewSignIn() {
  await init();
  await pca.acquireTokenRedirect({ scopes: AUTH.scopes, account: account() || undefined });
}
