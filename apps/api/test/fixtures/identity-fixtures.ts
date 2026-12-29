import type { Server } from 'node:net';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { inArray, or } from 'drizzle-orm';
import type Redis from 'ioredis';
import request from 'supertest';
import { AccessTokenService } from '../../src/identity/auth/access-token.service';
import { RedisIoAdapter } from '../../src/realtime/socket-io.adapter';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
} from '../../src/payments/provider/payment-provider';
import { REDIS } from '../../src/redis/redis.constants';
import { uuidv7 } from 'uuidv7';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import type { Env } from '../../src/config/env.validation';
import { ShutdownDrain } from '../../src/health/shutdown-drain';
import type { Database } from '../../src/database/database.module';
import { DRIZZLE } from '../../src/database/drizzle.constants';
import * as schema from '../../src/database/schema';
import type { DeviceStatus, UserRole } from '../../src/database/schema/enums';
import { PasswordHasher } from '../../src/identity/crypto/password.hasher';
import {
  generateSecret,
  hashSecret,
} from '../../src/identity/crypto/secret-token';

export const FIXTURE_PASSWORD = 'a-perfectly-fine-password';

/**
 * Shared harness for the identity e2e suites. Boots the real `AppModule`
 * through the real `configureApp`, so nothing under test is stubbed — and
 * tracks every row it creates so a suite can clean up after itself without
 * touching rows it does not own.
 */
export class IdentityHarness {
  private constructor(
    readonly app: NestExpressApplication,
    readonly db: Database,
    private readonly wsAdapter: RedisIoAdapter,
    private readonly userIds: string[] = [],
    private readonly deviceIds: string[] = [],
    private readonly categoryIds: string[] = [],
  ) {}

  /**
   * `redis` replaces the shared client for the lifetime of the app. It exists
   * for the outage suites: pointing the whole application at a dead Redis is
   * the only way to see what the request pipeline does when the dependency is
   * gone, and every other suite leaves it alone and gets the real one.
   */
  static async boot({
    redis,
    paymentProvider,
    shutdownDrainSeconds,
  }: {
    redis?: Redis;
    /**
     * Replaces the Stripe adapter for the lifetime of the app. The gateway's
     * *answer* is the input to decisions no other seam can reach — whether an
     * ageing order's intent had already been paid, for one — and those branches
     * cannot be reached against the real Stripe without confirming payments
     * from a test. Every other suite leaves it alone and gets the real adapter.
     */
    paymentProvider?: Partial<PaymentProvider>;
    /**
     * The drain a stopping instance waits out. The environment variable cannot
     * be set from a test: ConfigModule validates it when AppModule is loaded.
     */
    shutdownDrainSeconds?: number;
  } = {}): Promise<IdentityHarness> {
    const builder = Test.createTestingModule({ imports: [AppModule] });
    if (redis) builder.overrideProvider(REDIS).useValue(redis);
    if (paymentProvider) {
      builder.overrideProvider(PAYMENT_PROVIDER).useValue(paymentProvider);
    }
    if (shutdownDrainSeconds !== undefined) {
      const config = {
        get: () => shutdownDrainSeconds,
      } as unknown as ConfigService<Env, true>;
      builder
        .overrideProvider(ShutdownDrain)
        .useValue(new ShutdownDrain(config));
    }
    const moduleRef = await builder.compile();

    const app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      // Same pair `main.ts` uses. The webhook suite needs `req.rawBody`, and a
      // harness that boots differently from production would be testing a
      // different app than the one that ships.
      rawBody: true,
    });
    configureApp(app, { corsOrigins: [] });
    /**
     * The same adapter `main.ts` installs. Without it Nest falls back to a
     * plain `IoAdapter`, and every gateway suite would pass against a
     * single-instance Socket.IO that production never runs — the exact class of
     * "green for a reason unrelated to the code" this harness exists to avoid.
     */
    const wsAdapter = new RedisIoAdapter(app, []);
    app.useWebSocketAdapter(wsAdapter);

    // `listen(0)`, not `init()`. Handed a server that is not listening,
    // supertest calls `app.listen(0)` itself — and the request that did so
    // then closes that shared server the moment it completes. Sequential
    // requests never notice; a `Promise.all` burst has its server shut down
    // underneath it, and whichever siblings were still connecting die with
    // ECONNRESET. Binding here means the harness owns the lifetime and
    // supertest only ever borrows the address.
    await app.listen(0);

    return new IdentityHarness(app, app.get<Database>(DRIZZLE), wsAdapter);
  }

  http() {
    return request(this.app.getHttpServer());
  }

  /**
   * The origin the app is actually listening on.
   *
   * supertest resolves the ephemeral port for itself; a Socket.IO client cannot,
   * so it needs the address `listen(0)` settled on.
   */
  url(): string {
    const address = (this.app.getHttpServer() as Server).address();
    if (address === null || typeof address === 'string') {
      throw new Error('harness is not listening on a TCP port');
    }
    return `http://127.0.0.1:${address.port}`;
  }

  /** Creates a staff account with a known password and returns its identity. */
  async createStaff(
    role: UserRole,
    { isActive = true } = {},
  ): Promise<{ id: string; email: string; role: UserRole }> {
    const id = uuidv7();
    const email = `fixture-${role.toLowerCase()}-${id}@cafepos.test`;
    await this.db.insert(schema.users).values({
      id,
      email,
      passwordHash: await new PasswordHasher().hash(FIXTURE_PASSWORD),
      displayName: `Fixture ${role}`,
      role,
      isActive,
    });
    this.userIds.push(id);
    return { id, email, role };
  }

  /**
   * A token minted directly, without spending a login.
   *
   * `accessTokenFor` goes through `POST /auth/login` on purpose, and for a
   * suite testing authentication that is the point. For a suite testing
   * websockets or the board it is an accident with a cost: §10.2 limits logins
   * to 20 per fifteen minutes **per source address**, every suite in the run
   * shares one, and the counters outlive the process. A handful of fixtures
   * doing it politely still adds up to some *other* suite failing on a 429 —
   * which reads as a bug in that suite, nowhere near the fixture that spent the
   * budget.
   *
   * The token is identical either way: `AccessTokenService` is what login calls
   * once it has checked the password, so nothing about the credential under
   * test changes. What is skipped is the part `auth-http` already covers.
   */
  async tokenFor(role: UserRole): Promise<string> {
    const { id } = await this.createStaff(role);
    return this.tokenForUserId(id, role);
  }

  /** A second, distinct token for an existing account — each has its own `jti`. */
  async tokenForUserId(userId: string, role: UserRole): Promise<string> {
    const { accessToken } = await this.app
      .get(AccessTokenService)
      .issue({ id: userId, role });
    return accessToken;
  }

  /** Logs in over HTTP so the token is minted by the same code path clients use. */
  async accessTokenFor(role: UserRole): Promise<string> {
    const { email } = await this.createStaff(role);
    return this.accessTokenForEmail(email);
  }

  /**
   * A token for an account that already exists.
   *
   * Separate from `accessTokenFor`, which mints a fresh account every call —
   * anything reasoning about *one* user holding *several* sessions (a till and
   * a wall screen, say) needs the account held fixed while the tokens differ.
   * Each login issues a new `jti`, which is exactly what makes them distinct.
   */
  async accessTokenForEmail(email: string): Promise<string> {
    const res = await this.http()
      .post('/api/v1/auth/login')
      .send({ email, password: FIXTURE_PASSWORD });

    if (res.status !== 200) {
      throw new Error(
        `fixture login for ${email} failed with ${res.status}: ${JSON.stringify(res.body)}`,
      );
    }
    return (res.body as { accessToken: string }).accessToken;
  }

  /** Creates a paired kiosk and returns the raw device token. */
  async createDevice(
    status: DeviceStatus = 'ACTIVE',
  ): Promise<{ id: string; token: string }> {
    const id = uuidv7();
    const token = generateSecret();
    await this.db.insert(schema.kioskDevices).values({
      id,
      name: `Fixture Kiosk ${id}`,
      tokenHash: hashSecret(token),
      status,
    });
    this.deviceIds.push(id);
    return { id, token };
  }

  /** Registers a device this harness did not create, so cleanup still covers it. */
  trackDevice(id: string): void {
    this.deviceIds.push(id);
  }

  /**
   * Registers a user this harness did not insert, so cleanup still covers it.
   *
   * `createStaff` writes the row itself and tracks it; an account created by
   * calling `POST /users` is invisible here, and therefore never deleted. That
   * gap leaked four accounts per run out of `users-http` — twenty-four of them
   * had piled up in the development database. Call this with the id from any
   * 201, exactly as `trackDevice` is called after pairing one.
   */
  trackUser(id: string): void {
    this.userIds.push(id);
  }

  /** Registers a category made through the API. Its items go with it. */
  trackCategory(id: string): void {
    this.categoryIds.push(id);
  }

  /**
   * Drops every rate-limit counter.
   *
   * A test suite hammers one endpoint from one address, which is exactly what
   * §10.2's limits exist to stop — `POST /devices/activate` allows five per
   * hour, and a suite exercising pairing blows through that in seconds. Call
   * this between cases so each one starts from the budget it assumes; a suite
   * that means to test the limit itself simply does not.
   */
  async clearRateLimits(): Promise<void> {
    const redis = this.app.get<Redis>(REDIS);
    const keys = await redis.keys('throttle:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  /**
   * Removes this harness's rows and shuts the app down.
   *
   * The teardown is wrapped so `app.close()` runs even when a delete fails:
   * without that, one failed cleanup query leaves the pg pool and the Redis
   * connection open, Jest never exits, and the suite looks like it hung rather
   * than like it failed.
   */
  async close(): Promise<void> {
    try {
      await this.purgeOrders();
      if (this.categoryIds.length > 0) {
        await this.db
          .delete(schema.menuItems)
          .where(inArray(schema.menuItems.categoryId, this.categoryIds));
        await this.db
          .delete(schema.categories)
          .where(inArray(schema.categories.id, this.categoryIds));
      }
      if (this.userIds.length > 0) {
        await this.db
          .delete(schema.refreshTokens)
          .where(inArray(schema.refreshTokens.userId, this.userIds));
        // Devices registered *through the API* during a test reference these
        // users, so they have to go before the users do — tracked ids alone
        // would miss them and trip the foreign key.
        await this.db
          .delete(schema.kioskDevices)
          .where(inArray(schema.kioskDevices.registeredBy, this.userIds));
      }
      if (this.deviceIds.length > 0) {
        await this.db
          .delete(schema.kioskDevices)
          .where(inArray(schema.kioskDevices.id, this.deviceIds));
      }
      if (this.userIds.length > 0) {
        await this.db
          .delete(schema.users)
          .where(inArray(schema.users.id, this.userIds));
      }
    } finally {
      try {
        await this.app.close();
      } finally {
        /**
         * Explicit, because Nest never calls the WebSocket adapter's `close`
         * — measured, not assumed. Left to `app.close()`, every booted harness
         * would leak a retrying pub/sub pair, and by the end of a full run the
         * accumulated churn starves the suites that come last: they fail on
         * timing, in the parallel run only, nowhere near the cause.
         */
        await this.wsAdapter.dispose();
      }
    }
  }

  /**
   * Removes orders placed by this harness's principals, before the principals
   * themselves go.
   *
   * Found by owner rather than tracked by id, the way devices created through
   * the API are already found by `registeredBy`: every order a suite can create
   * is placed by one of its own kiosks or staff accounts, and an ordering test
   * that forgot to call a tracker would otherwise leave rows behind — and hold
   * a foreign key that stops its own device and user cleanup.
   *
   * Deleted children-first because the schema says so: `order_items.order_id`
   * is ON DELETE RESTRICT (an order that has been sold is not something a
   * cascade should quietly erase) and the history rows carry no rule at all.
   * Only `order_item_options` cascades, from its line.
   *
   * Public, and also called by `close()`. An ordering suite has to run this
   * *before* it deletes the menu items its orders point at, and `close()` shuts
   * the pg pool down — so a suite that waited for close() would be holding a
   * foreign key it could no longer delete through. Running twice is a no-op.
   */
  async purgeOrders(): Promise<void> {
    const owners = [
      ...(this.deviceIds.length > 0
        ? [inArray(schema.orders.kioskDeviceId, this.deviceIds)]
        : []),
      ...(this.userIds.length > 0
        ? [inArray(schema.orders.createdByUserId, this.userIds)]
        : []),
    ];
    if (owners.length === 0) return;

    const mine = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(or(...owners));
    if (mine.length === 0) return;

    const orderIds = mine.map((row) => row.id);

    /**
     * Money first, and by hand.
     *
     * §7.4 makes the order/payment FKs `RESTRICT` on purpose — history must
     * never dangle — so unlike `order_item_options`, nothing here cascades and
     * a suite that writes a single payment row leaves this purge unable to
     * delete its own orders. The failure surfaces in teardown, after every
     * assertion has already passed, which makes it read as a harness bug rather
     * than as the test's own leak.
     */
    const paid = await this.db
      .select({ id: schema.payments.id })
      .from(schema.payments)
      .where(inArray(schema.payments.orderId, orderIds));

    if (paid.length > 0) {
      const paymentIds = paid.map((row) => row.id);
      await this.db
        .delete(schema.refunds)
        .where(inArray(schema.refunds.paymentId, paymentIds));
      await this.db
        .delete(schema.paymentEvents)
        .where(inArray(schema.paymentEvents.paymentId, paymentIds));
      await this.db
        .delete(schema.payments)
        .where(inArray(schema.payments.id, paymentIds));
    }

    await this.db
      .delete(schema.orderItems)
      .where(inArray(schema.orderItems.orderId, orderIds));
    await this.db
      .delete(schema.orderStatusHistory)
      .where(inArray(schema.orderStatusHistory.orderId, orderIds));
    await this.db
      .delete(schema.orders)
      .where(inArray(schema.orders.id, orderIds));
  }
}
