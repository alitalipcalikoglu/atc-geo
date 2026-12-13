import { Config } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Database } from './db.js';
import { IpFlags } from './domain/ip-flags.js';
import { IpLookup } from './domain/ip-lookup.js';
import { MmdbRefresher } from './domain/mmdb-refresher.js';
import { TimezoneLocator } from './domain/timezone-locator.js';
import { Phone } from './domain/phone.js';
import { PlacesService } from './domain/places-service.js';
import { Reference } from './domain/reference.js';
import { GeoApi } from './http/geo-api.js';
import { CollectionStore } from './store/collection-store.js';
import { PlaceStore } from './store/place-store.js';

/** Composition root: wires configuration, reference data, IP databases, storage, domain and HTTP; owns the process lifecycle. */
export class Application {
  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.reference = Reference.load();
    this.phone = new Phone(this.reference);
    this.flags = new IpFlags({ path: config.ipFlagsFile });
    this.timezones = new TimezoneLocator({ path: config.tzFile });
    this.ipLookup = new IpLookup({ reference: this.reference, paths: config, flags: this.flags });
    this.refresher = config.mmdbRefresh ? new MmdbRefresher({ options: config.mmdbRefresh, target: config.mmdbPath, allowInsecure: config.allowInsecureUrls, ipLookup: this.ipLookup }) : null;
    this.collections = new CollectionStore(this.db);
    this.placeStore = new PlaceStore(this.db);
    this.places = new PlacesService({ db: this.db, collections: this.collections, places: this.placeStore, options: config });
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    const api = new GeoApi({ config, audit: this.audit, ipLookup: this.ipLookup, reference: this.reference, phone: this.phone, places: this.places, collections: this.collections, placeStore: this.placeStore, db: this.db, version: this.version, flags: this.flags, timezones: this.timezones, refresher: this.refresher });
    const app = await api.build();
    this.app = app;
    this.ipLookup.logger = app.log;
    this.flags.logger = app.log;
    this.timezones.logger = app.log;
    this.ipLookup.tryLoad();
    this.flags.reload();
    this.timezones.reload();
    api.syncCapabilities();
    if (this.refresher) { this.refresher.logger = app.log; this.refresher.start(); }
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => this.app?.close(),
        // Worker: aborts a database download in progress and removes its temp files.
        () => this.refresher?.stop(),
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    // Not a shutdown step: reloads the IP database in place, independent of the lifecycle above.
    process.on('SIGHUP', () => {
      app.log.info('SIGHUP: reloading IP database, IP flags and time zone polygons');
      this.ipLookup.tryLoad();
      this.flags.reload();
      this.timezones.reload();
      api.syncCapabilities();
      api.invalidateReady();
    });
    this.audit.logger = app.log;
    this.audit.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, countries: this.reference.all.length, ipDatabase: this.ipLookup.info().city?.type ?? null, collections: this.collections.all().length }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    if (process.send) process.send('ready'); // PM2 wait_ready
  }

}
