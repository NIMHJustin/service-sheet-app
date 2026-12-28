// Connection settings for VetEquip's Microsoft 365 tenant.
// None of these values are secrets: they identify the app, the tenant and the site.

export const AUTH = {
  clientId: '3d3410ae-c96f-4147-83d7-dcc25c58b348',
  tenantId: '10109337-8f3a-4a1c-be74-4921905f225e',
  scopes: ['https://graph.microsoft.com/Sites.Selected', 'User.Read'],
  // Asked for separately so uploads never depend on it; needs admin consent in Entra.
  mailScopes: ['https://graph.microsoft.com/Mail.Send'],
};

export const SHAREPOINT = {
  // Graph site ID: hostname, site collection ID, web ID
  siteId: 'vetequip.sharepoint.com,ee2f1b11-847b-4791-a7b6-2a31294bc742,12fa5724-91bb-4e88-bb04-32bc68071380',
  recordsList: 'Service Records',
  partsList: 'Parts Used',
  certificatesLibrary: 'Service Certificates',
  fleetList: 'Fleet Vaporizers',
  movesList: 'Fleet Movements',
  invPartsList: 'RAS4 Parts',
  invTxnList: 'RAS4 Transactions',
};

// RAS-4 parts inventory (Justin only for now).
export const INVENTORY = {
  goal: 30,                 // complete units to keep in stock
  growth: 0.05,             // added to the packing-slip trend: Revvity's 2026 outlook was about +5% organic growth
  reviewDays: 30,           // an order covers this much demand beyond its lead time
  defaultLeadDays: 28,
  reorderTo: ['marie@vetequip.com'],
  reorderCc: ['bob@vetequip.com'],
  users: ['justin@vetequip.com'],
};

// Who is emailed when a vaporizer-only shop service uploads: the unit is ready to ship back.
// Sent from the technician's own mailbox (needs the Mail.Send permission on the app registration).
// Who gets the billing email when a technician taps Finish on a job.
// Bob is copied on billing emails only when the job includes service done in the shop.
export const BILLING_EMAIL = { to: ['marie@vetequip.com'], cc: [], shopCc: ['bob@vetequip.com'], greeting: 'Marie' };

export const SHOP_READY_EMAIL = { to: ['marie@vetequip.com'], cc: ['bob@vetequip.com'] };

// Where fleet units sit when they are not out: shown as their location.
export const HOME_LOCATION = 'VetEquip';

// Annual efficacy test.
export const FLEET_TEST_MONTHS = 12;

export const GRAPH = 'https://graph.microsoft.com/v1.0';

export const DEFAULT_FEES = { full: '225.00', vap: '100.00' };

export const SUPPORT_PHONE = '800-466-6463';

// Accounts that see the Dashboard. This only hides the screen; the data itself is protected
// by SharePoint permissions.
export const DASHBOARD_USERS = ['justin@vetequip.com'];
