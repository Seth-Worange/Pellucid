// The avatar is a fixed-size RGBA thumbnail. Never store a URL, HTML, original
// file, metadata or an encoded image that another device would need to decode.
export const avatarSize = 96;
export const profileBodyLimit = 54 * 1024;
export const nameLimit = 40;
export const bioLimit = 120;
export const deletionPhrase = (email:string) => 'DELETE '+email;
export type Plan = 'free' | 'plus' | 'pro';
export type Profile = { revision:number; displayName:string; bio:string; avatar:string | null };
export type AccountData = {
  profile:Profile;
  passwordSet?:boolean;
  textUsage?:{used:number;limit:number};
  quota:{reserved:number; stored:number; limit:number};
};

export function profileText(value:unknown, max:number):value is string {
  return typeof value === 'string' && value.length <= max && value === value.trim()
    && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value);
}

export function validProfile(value:unknown):value is Profile {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4) return false;
  const p = value as Profile;
  return Number.isSafeInteger(p.revision) && p.revision >= 0 && p.revision < Number.MAX_SAFE_INTEGER
    && profileText(p.displayName,nameLimit) && profileText(p.bio,bioLimit)
    && (p.avatar === null || (typeof p.avatar === 'string' && p.avatar.length === avatarSize*avatarSize*4/3*4
      && !/[^a-zA-Z0-9+/]/.test(p.avatar)));
}
