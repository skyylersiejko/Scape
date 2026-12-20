import { expect, it } from 'vitest';
import { isPermissionDenied } from '../../src/net/answers';

it('knows a refusal of the rules by the code or by the words, however they are written', () => {
  const refusals = [
    Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' }),
    new Error('permission_denied at /mm/q/u1'),
    { code: 'permission_denied' },
    { message: 'Permission denied' },
  ];
  expect(refusals.map(isPermissionDenied)).toEqual([true, true, true, true]);
});

it('takes nothing else for one', () => {
  expect([new Error('Client is offline.'), { code: 7 }, 'PERMISSION_DENIED', null, undefined].map(isPermissionDenied)).toEqual([false, false, false, false, false]);
});
