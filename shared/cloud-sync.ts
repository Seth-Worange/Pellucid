import type { Plan } from './account.ts';

export type OAuthProvider = 'google' | 'github';
export type ConflictSide = {
  text: string;
  deleted: boolean;
  purged?: boolean;
  missing?: boolean;
  collection?: string;
};
export type ConflictField = 'title' | 'note' | 'version' | 'annotations' | 'turns' | 'chat' |
  'insights' | 'knowledge_cards' | 'reading_materials' | 'organizer' | 'collection' | 'position' |
  'pinned' | 'meta' | 'drawing' | 'pdf' | 'image' | 'trash';
export type ConflictChange = { field: ConflictField; local?: string; cloud?: string };
export type ConflictPreview = {
  local: ConflictSide;
  cloud: ConflictSide & { invalid?: boolean };
  changes?: ConflictChange[];
  total?: number;
  issue?: 'incomplete' | 'unsupported';
};
export type LoginIdentity = {
  provider: OAuthProvider;
  emailHint?: string;
  key: string;
  removable: boolean;
};

export const signInErrors = {
  lastAdmin: ['请先指定另一位管理员，再删除此账户。','Assign another administrator before deleting this account.'],
  deleteMismatch: ['确认文字与当前账户不符。','The confirmation does not match this account.'],
  deleteUnknown: ['未能确认删除结果，请检查网络并刷新账户状态。','Could not confirm deletion. Check your connection and refresh your account.'],
  accountUpgrade: ['账户服务尚未更新，请稍后重试。','The account service needs an update. Try again later.'],
  deviceChanged: ['设备登录状态已改变，请刷新设备列表。','The device session changed. Refresh the device list.'],
  deviceConnection: ['无法刷新设备列表，请检查网络或代理设置。','Could not refresh devices. Check your network or proxy settings.'],
  invite: ['请使用受邀邮箱，或先在注册页兑换邀请码。','Use your invited email or redeem an invitation code on the sign-up page.'],
  inviteCode: ['无法兑换。请核对邮箱和邀请码，或确认该邮箱是否已获邀请。','Check your email and invitation code. This email may already be invited.'],
  oauthFailed: ['未能完成授权，请重新登录。','Authorization failed. Please sign in again.'],
  oauthTimeout: ['授权已超时，请重新登录。','Authorization timed out. Please sign in again.'],
  oauthCancelled: ['已取消登录。','Sign-in cancelled.'],
  linkingDisabled: ['项目尚未开启账号绑定，请在 Supabase 中开启 Allow manual linking。','Enable Allow manual linking in Supabase before linking accounts.'],
  identityTaken: ['该登录方式已属于其他账号。请先登录那个账号核对资料，两个账号不会自动合并。','This sign-in belongs to another account. Sign in there to review your data. Accounts stay separate.'],
  keepLogin: ['请先添加并验证另一个能登录当前邮箱的方式。','Add and verify another sign-in for your current email first.'],
  recentLogin: ['请退出并重新登录，在 15 分钟内完成此操作。','Sign out and sign back in, then complete this action within 15 minutes.'],
  unlinkFailed: ['未能确认解绑结果，请刷新登录方式。','Could not confirm removal. Refresh your sign-in methods.'],
  linkFailed: ['暂时无法确认绑定结果，请重试。','Could not verify the link. Please try again.'],
  linkTimeout: ['绑定已超时，请重试。','Linking timed out. Please try again.'],
  quota: ['已达邮件发送上限，仍可尝试最新邮件中的链接或验证码。', 'Email limit reached. You can still try the latest link or code.'],
  send: ['发信过于频繁，请稍后再发。已有邮件可直接验证。', 'Too many email requests. Try the latest link or code, or wait before resending.'],
  verify: ['验证次数过多。请稍后重试，无需重新发信。', 'Too many verification attempts. Wait and retry without sending another email.'],
  password: ['密码登录尝试过多，请稍后重试。', 'Too many password sign-in attempts. Please wait before retrying.'],
  credentials: ['请检查邮箱和 Pellucid 账号密码。', 'Check your email and Pellucid account password.'],
  unconfirmed: ['请先验证邮箱。可使用注册邮件中的链接或验证码。', 'Confirm your email with the link or code from your sign-up email.'],
  mailCallback: ['邮件验证没有完成，请检查邮箱或使用最新的验证码。','Email sign-in was not completed. Check your inbox or use the latest code.'],
  team: ['邮件服务尚未对外开放，请联系管理员。', 'Email delivery is restricted to the project team. Contact the administrator.'],
  signupDisabled: ['暂未开放邮箱注册。', 'Email registration is currently disabled.'],
  newPassword: ['密码至少 8 个字符，不能全为空格，最多 72 字节。', 'Use at least 8 characters, up to 72 bytes. Include a non-space character.'],
  weakPassword: ['密码不符合安全要求，请使用更强的密码。', 'This password does not meet the security requirements. Choose a stronger one.'],
  samePassword: ['新密码不能与当前密码相同。', 'Choose a password different from your current one.'],
  currentPassword: ['请输入正确的当前密码。', 'Enter your current password.'],
  mfa: ['此账号需要多因素验证才能修改密码，请联系管理员。', 'This account requires multi-factor authentication to change the password. Contact the administrator.'],
  reauthentication: ['请先获取邮箱验证码，验证身份后再设置密码。', 'Request an email code to verify your identity before setting a password.'],
  invalidNonce: ['邮箱验证码无效或已过期，请检查最新邮件。', 'Invalid or expired verification code. Check your latest email.'],
  reauthenticate: ['验证码发送过于频繁，请稍后再试。', 'Too many code requests. Please wait before retrying.'],
  setPassword: ['设置密码的尝试次数过多，请稍后再试。', 'Too many password changes. Please wait before retrying.'],
  session: ['登录状态已更改，请重新打开账号设置。', 'Your sign-in has changed. Reopen account settings.'],
  expired: ['登录链接或验证码无效、已使用或已过期，请检查最新邮件。', 'The link or code is invalid, used or expired. Check your latest email.'],
  link: ['请从本项目的登录邮件中复制完整链接，或输入数字验证码。', 'Copy the full sign-in link from this project’s email or enter the numeric code.'],
  mismatch: ['登录邮件与当前邮箱不匹配。', 'This sign-in link is for another email address.'],
} as const;

export type SignInMethod = 'send' | 'verify' | 'password' | 'reauthenticate' | 'setPassword';

// Auth counts Unicode characters for the minimum and UTF-8 bytes for the maximum.
export function validNewPassword(password:string) {
  return /\S/u.test(password) && Array.from(password).length>=8 && new TextEncoder().encode(password).length<=72;
}

function workerUrl(input:unknown) {
  if (typeof input!=='string') return;
  try {
    const url=new URL(input);
    const localhost=url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
    if ((url.protocol==='https:' || localhost) && !url.username && !url.password && !url.search && !url.hash) return url;
  } catch { /* invalid URL */ }
}

export function fileWorkerOrigin(input:unknown) {
  const url=workerUrl(input);
  if (url?.pathname==='/') return url.origin;
}

export function adminConsoleUrl(input:unknown) {
  const url=workerUrl(input);
  if (url?.pathname==='/console/') return url.origin+'/console/';
}

export interface CloudStatus {
  configured: boolean;
  oauthProviders?: OAuthProvider[];
  linkedProviders?: OAuthProvider[];
  identities?: LoginIdentity[];
  oauthPending?: OAuthProvider;
  mail?: {attempt:string;state:'waiting'|'ready'|'expired'};
  filesAvailable: boolean;
  device: string;
  devices: { id: string; label: string; seen: string; ref?:string }[];
  devicesCheckedAt?:number;
  email?: string;
  plan?: Plan;
  admin?: boolean;
  adminUrl?: string;
  authSession?: string;
  restoring?: boolean;
  portrait?: {pixels:string;plan:Plan};
  recentLogin?: boolean;
  resetAllowed?: boolean;
  profileSession?: string;
  retryAt?: Partial<Record<SignInMethod,number>>;
  enabled: boolean;
  syncBound?: boolean;
  files: boolean;
  fileLimit?: boolean;
  fileUnavailable?: boolean;
  syncing: boolean;
  pending: number;
  blocked?: number;
  blockedTitles?: (string|null)[];
  textUsage?: { used:number; limit:number };
  includeChats?: boolean;
  includeWeb?: boolean;
  lastSync?: number;
  error?: 'network' | 'login' | 'configuration' | 'binding' | 'file' | 'paused' | 'credential' | 'textLimit' | 'rateLimit';
  conflicts: { key:string; title:string; rev:number; generation:number; sourceRev?:number; unreadable?:0|1 }[];
  received: number;
}
