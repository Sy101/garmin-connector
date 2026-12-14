// Key names for the account-identity rule, written from the requirement (not from the server's rule), and the casings
// every name must be recognised in. Shared by the unit and stdio tests; not a test file itself.

// The account owner's identity: owner id, names and profile images; user (profile) ids, names; names; e-mail.
export const IDENTITY_NAMES = [
  'ownerId', 'ownerPk', 'ownerUserId', 'ownerName', 'ownerFullName', 'ownerDisplayName', 'ownerFirstName', 'ownerLastName',
  'ownerProfileImageUrlSmall', 'ownerProfileImageUrlMedium', 'ownerProfileImageUrlLarge',
  'userId', 'userPk', 'userNumber', 'userProfileId', 'userProfilePk', 'userProfileNumber',
  'userName', 'userDisplayName', 'userFullName', 'userProfileFullName', 'userProfileDisplayName',
  'profileId', 'displayName', 'fullName', 'firstName', 'lastName', 'nickname',
  'email', 'eMail', 'emailAddress', 'userEmail', 'profileImageUrl', 'profileImageUrlLarge', 'profileImageUuid',
];

// Objects that are about the account owner as a whole; dropped with everything inside.
export const CONTAINER_NAMES = ['owner', 'owners', 'userInfo', 'userInfoDto', 'ownerDto'];

// Real data whose names look similar. emailNotificationsEnabled is a setting (a flag), not an address, so it stays.
export const SURVIVOR_NAMES = ['displayNameOfCourse', 'ownerless', 'ownershipType', 'nicknameCount', 'userMaxHeartRate', 'usersCount', 'emailNotificationsEnabled'];

// camelCase, PascalCase, lower case, UPPER CASE, snake_case and kebab-case of one camelCase name.
export function casings(camel) {
  const words = camel.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(' ');
  return [camel, camel[0].toUpperCase() + camel.slice(1), camel.toLowerCase(), camel.toUpperCase(), words.join('_'), words.join('-')];
}
