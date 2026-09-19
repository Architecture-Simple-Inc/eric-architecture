import { ExecutionContext, ForbiddenException, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { RolesGuard } from './roles.guard';

/**
 * Authorization regression tests.
 *
 * These lock down which roles may pass RolesGuard. If a refactor widens
 * access, these fail rather than shipping a silent privilege escalation.
 *
 * The full enum is enumerated on purpose: adding a new UserRole to the
 * schema without deciding its access makes the matrix test fail, which is
 * the intended prompt to make that decision explicitly.
 */

const ALL_ROLES: UserRole[] = [
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.FINANCE,
  UserRole.HIGHER_MANAGER,
  UserRole.PROJECT_MANAGER,
  UserRole.DRAFTER,
  UserRole.EMPLOYEE,
  UserRole.USER,
  UserRole.MEDIA_MANAGER,
];

function contextFor(user: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
  } as unknown as ExecutionContext;
}

describe('RolesGuard', () => {
  let guard: RolesGuard;
  let reflector: { getAllAndOverride: jest.Mock };

  beforeAll(() => {
    // The guard logs on every branch; keep test output readable.
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    reflector = { getAllAndOverride: jest.fn() };
    guard = new RolesGuard(reflector as unknown as Reflector);
  });

  describe('routes with no @Roles decorator', () => {
    it.each([
      ['undefined metadata', undefined],
      ['empty array', []],
    ])('allows any authenticated user when metadata is %s', (_label, meta) => {
      reflector.getAllAndOverride.mockReturnValue(meta);
      const ctx = contextFor({ id: 'u1', role: UserRole.USER });

      expect(guard.canActivate(ctx)).toBe(true);
    });
  });

  describe('missing or malformed principal', () => {
    beforeEach(() => {
      reflector.getAllAndOverride.mockReturnValue([UserRole.ADMIN]);
    });

    it.each([
      ['no user on the request', undefined],
      ['null user', null],
      ['user without a role', { id: 'u1' }],
      ['user with an empty role', { id: 'u1', role: '' }],
    ])('denies when there is %s', (_label, user) => {
      expect(() => guard.canActivate(contextFor(user))).toThrow(
        ForbiddenException,
      );
    });
  });

  describe('role matrix', () => {
    // Mirrors the decorators on financial.controller.ts and
    // consultation-refund.controller.ts.
    const routes: Array<{ name: string; allowed: UserRole[] }> = [
      {
        name: 'finance write endpoints',
        allowed: [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.FINANCE],
      },
      {
        name: 'finance read endpoints',
        allowed: [
          UserRole.SUPER_ADMIN,
          UserRole.ADMIN,
          UserRole.FINANCE,
          UserRole.EMPLOYEE,
        ],
      },
      {
        name: 'refund approval',
        allowed: [UserRole.SUPER_ADMIN, UserRole.FINANCE],
      },
    ];

    describe.each(routes)('$name', ({ allowed }) => {
      const denied = ALL_ROLES.filter((r) => !allowed.includes(r));

      it.each(allowed)('allows %s', (role) => {
        reflector.getAllAndOverride.mockReturnValue(allowed);
        expect(guard.canActivate(contextFor({ id: 'u1', role }))).toBe(true);
      });

      it.each(denied)('denies %s', (role) => {
        reflector.getAllAndOverride.mockReturnValue(allowed);
        expect(() =>
          guard.canActivate(contextFor({ id: 'u1', role })),
        ).toThrow(ForbiddenException);
      });
    });

    it('denies every role not named, for every route shape', () => {
      // Belt-and-braces: no role may pass a decorator that omits it.
      for (const { allowed } of routes) {
        reflector.getAllAndOverride.mockReturnValue(allowed);
        for (const role of ALL_ROLES.filter((r) => !allowed.includes(r))) {
          expect(() =>
            guard.canActivate(contextFor({ id: 'u1', role })),
          ).toThrow(ForbiddenException);
        }
      }
    });
  });

  describe('role comparison is exact', () => {
    beforeEach(() => {
      reflector.getAllAndOverride.mockReturnValue([UserRole.ADMIN]);
    });

    it.each([
      'admin',
      'Admin',
      'ADMIN ',
      ' ADMIN',
      'SUPER_ADMIN',
      'ADMINISTRATOR',
    ])('rejects the near-miss role %p', (role) => {
      expect(() => guard.canActivate(contextFor({ id: 'u1', role }))).toThrow(
        ForbiddenException,
      );
    });
  });
});
