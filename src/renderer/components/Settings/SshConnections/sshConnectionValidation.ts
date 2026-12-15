import type { SshConnectionInput } from '../../../types/ssh';
import { sshFieldMessage } from './sshErrors';

export const controls = /[\u0000-\u001f\u007f-\u009f]/;
const spaceOrControl = /[\s\u0000-\u001f\u007f-\u009f]/;
export const bareSshHost = (host: string) => host.replace(/^\[|\]$/g, '');
const validHost = (host: string) => {
  if (/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(host)) return true;
  if (!host.includes(':') || !/^(?:\[[0-9a-f:.]+\]|[0-9a-f:.]+)$/i.test(host)) return false;
  try { return !!new URL('http://' + (host.startsWith('[') ? host : `[${host}]`)).hostname; } catch { return false; }
};

type Field = 'host' | 'port' | 'user' | 'identityFile';
export type SshTargetInput = Pick<SshConnectionInput, Field | 'auth'>;

export function validateSshTarget({ host, port, user, auth, identityFile }: SshTargetInput) {
  const errors: Partial<Record<Field, string>> = {};
  const check = (field: Field, code?: string) => { if (code) errors[field] = sshFieldMessage(field, code); };
  const identity = identityFile ?? '';
  check('host', !host ? 'required' : host.startsWith('-') ? 'leading-dash' : spaceOrControl.test(host) || !validHost(host) ? 'invalid' : [...bareSshHost(host)].length > 255 ? 'length' : undefined);
  check('port', !Number.isInteger(port) || port < 1 || port > 65535 ? 'range' : undefined);
  check('user', [...user].length > 128 ? 'length' : user.startsWith('-') ? 'leading-dash' : spaceOrControl.test(user) || user.includes('@') ? 'invalid' : undefined);
  if (auth === 'keyFile') check('identityFile', !identity.trim() ? 'required' : [...identity].length > 4096 ? 'length' : controls.test(identity) ? 'invalid' : undefined);
  return errors;
}
