/** Serveur local (développement ou hébergement classique). Sur Vercel, c'est api/index.js qui sert l'application. */
import { config, smtpEnabled, storageRemote, stripeEnabled } from './config.ts';
import { loadSettings, scalar } from './db/index.ts';
import { migrate } from './db/migrate.ts';
import { processOutbox } from './lib/mailer.ts';
import { runReminders } from './jobs/reminders.ts';
import app, { housekeeping } from './app.ts';

await migrate();
await loadSettings(true);

const safe = (name: string, fn: () => Promise<unknown>) => () => void fn().catch((e) => console.error(`Tâche ${name} :`, e));
setInterval(safe('e-mails', processOutbox), 30_000).unref();
setInterval(safe('nettoyage', housekeeping), 15 * 60_000).unref();
setInterval(safe('relances', async () => { await loadSettings(true); await runReminders(); }), 60 * 60_000).unref();
setTimeout(safe('démarrage', async () => { await housekeeping(); await runReminders(); await processOutbox(); }), 3_000).unref();

app.listen(config.port, async () => {
  console.log(`\n  Socius démarré : ${config.baseUrl}`);
  console.log(`  Environnement : ${config.isProd ? 'production' : 'développement'} · SMTP : ${smtpEnabled() ? 'actif' : 'désactivé (journal)'} · Stripe : ${stripeEnabled() ? 'actif' : 'désactivé'} · Documents : ${storageRemote() ? 'Supabase Storage' : 'disque local'}`);
  if (!(await scalar('SELECT COUNT(*) FROM users'))) console.log('  Aucun utilisateur : lancez `npm run create-admin` ou `npm run seed` (données de démonstration).');
  console.log('');
});
