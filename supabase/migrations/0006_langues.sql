-- =============================================================================
-- Socius : langue préférée (interface et e-mails) des comptes et des membres.
-- À coller dans Supabase > SQL Editor après 0005_anonymisation_rgpd.sql (ré-exécutable sans risque).
-- (Inutile si vous déployez sur Vercel : appliqué automatiquement au build.)
--
-- users.locale   : choisie dans le sélecteur de langue par la personne connectée.
-- members.locale : langue de l'adhésion en ligne ou du compte lié ; les relances et
--                  confirmations envoyées au membre partent dans cette langue.
-- =============================================================================
alter table users add column if not exists locale text
  check (locale is null or locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$');

alter table members add column if not exists locale text
  check (locale is null or locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$');
