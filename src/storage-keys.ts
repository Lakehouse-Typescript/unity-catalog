import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { CatalogError, invalid, unsupported } from './errors.js';
import type { Entity, Session } from './store.js';
import { object, oneOf, str } from './validate.js';
import type { Row } from './types.js';

const fields = ['aws_iam_role', 's3_compatible_access_key', 'gcp_service_account_key'] as const;
export function endpoint(value: unknown) {
  const address = str(value, 'endpoint');
  if (!/^https?:\/\/[^/?#@\\\s]+$/i.test(address)) invalid('Expected a storage service origin');
  try {
    return new URL(address).origin;
  } catch {
    invalid('Invalid service endpoint');
  }
}
function seal(s: Session, e: Entity, secret: string) {
  const key = s.options.credentialKey;
  if (!key) unsupported('Configure a 32-byte credentialKey to store key-based credentials');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(e.id));
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  e.internal.encrypted = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
}
export function unseal(s: Session, e: Entity): string {
  try {
    const data = Buffer.from(e.internal.encrypted!, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', s.options.credentialKey!, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(e.id));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new CatalogError(503, 'TEMPORARILY_UNAVAILABLE', 'Storage credential is unavailable');
  }
}
export function configure(s: Session, e: Entity, body: Row) {
  const supplied = fields.filter((k) => body[k] != null);
  if (supplied.length !== 1) invalid('Provide one storage credential');
  const type = supplied[0]!;
  const value = object(body[type], type);
  const prior = e.details.aws_iam_role as Row | undefined;
  if (fields.some((k) => e.details[k] !== undefined && k !== type))
    invalid('Use the original credential type');
  e.details.purpose = oneOf(body.purpose ?? 'STORAGE', ['STORAGE'], 'purpose');
  if (type === 'aws_iam_role') {
    const arn = str(value.role_arn, 'role_arn');
    if (!/^arn:aws[a-z0-9-]*:iam::\d{12}:role\/[\w/+=,.@-]+$/.test(arn)) invalid('Invalid role ARN');
    e.details[type] = {
      role_arn: arn,
      external_id: prior?.role_arn === arn ? prior.external_id : randomUUID(),
    };
  } else if (type === 's3_compatible_access_key') {
    const role = value.role_arn === undefined ? undefined : str(value.role_arn, 'role_arn');
    if (role && !/^(arn|prn):[^*?$:]*:[^:]+:[^*?$:]*:[^*?$:]*:.+$/.test(role))
      invalid('Invalid storage role');
    if (!role && value.sts_endpoint !== undefined) invalid('An STS endpoint requires a role');
    e.details[type] = {
      access_key_id: str(value.access_key_id, 'access_key_id'),
      role_arn: role,
      ...(value.sts_endpoint !== undefined && { sts_endpoint: endpoint(value.sts_endpoint) }),
    };
    seal(s, e, str(value.secret_access_key, 'secret_access_key', 65536));
  } else {
    const email = str(value.email, 'email', 255);
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) invalid('Expected a service account email');
    e.details[type] = { email, private_key_id: str(value.private_key_id, 'private_key_id') };
    seal(s, e, str(value.private_key, 'private_key', 65536));
  }
}
