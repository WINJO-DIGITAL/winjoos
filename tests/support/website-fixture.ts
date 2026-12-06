import type { Pool } from "@/lib/db";

/**
 * The parts of the website's schema (winjo-digital/wnjo, supabase/migrations) that WINJO OS reads, reduced to the
 * columns it uses and their constraints. Created before WINJO OS's migrations so the os_src views are built over them.
 */
export const WNJO_TENANT = "00000000-0000-4000-8000-000000000001";

export async function createWebsiteTables(pool: Pool): Promise<void> {
  await pool.unsafe(`
    create table public.tenants (id uuid primary key, slug text not null unique, name text not null);
    insert into public.tenants values ('${WNJO_TENANT}', 'wnjo', 'WNJO'), ('00000000-0000-4000-8000-000000000002', 'client', 'Client');

    create table public.enquiries (
      id uuid primary key default gen_random_uuid(),
      reference text not null unique,
      kind text not null check (kind in ('contact', 'brief')),
      name text not null, email text not null, company text, topic text, budget text, timeline text,
      subject text not null, body text not null,
      created_at timestamptz not null default now(),
      tenant_id uuid not null references public.tenants(id),
      answers jsonb,
      handled_at timestamptz
    );
    create table public.quotes (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references public.tenants(id),
      reference text not null unique,
      enquiry_id uuid references public.enquiries(id) on delete set null,
      status text not null default 'draft' check (status in ('draft', 'sent', 'accepted', 'declined', 'expired', 'superseded')),
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table public.quote_acceptances (
      id uuid primary key default gen_random_uuid(),
      quote_id uuid not null references public.quotes(id)
    );
    create table public.deposits (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references public.tenants(id),
      quote_acceptance_id uuid not null references public.quote_acceptances(id),
      amount_pence integer not null check (amount_pence > 0),
      status text not null default 'pending' check (status in ('pending', 'paid', 'expired')),
      paid_at timestamptz,
      kind text not null default 'deposit' check (kind in ('deposit', 'balance')),
      check ((status = 'paid') = (paid_at is not null))
    );
    create table public.website_subscriptions (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references public.tenants(id),
      reference text not null unique,
      kind text not null default 'subscription' check (kind in ('subscription', 'one_off')),
      email text not null, name text not null, business_name text, enquiry_reference text
    );
    create table public.website_subscription_payments (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references public.tenants(id),
      subscription_id uuid not null references public.website_subscriptions(id),
      stripe_reference text not null unique,
      amount_pence integer not null check (amount_pence >= 0),
      billing_reason text,
      paid_at timestamptz not null default now()
    );
  `);
}

export type FixtureEnquiry = {
  reference: string; name: string; email: string; company?: string | null; topic?: string | null; kind?: "contact" | "brief";
  phone?: string; handled?: boolean; tenant?: string; createdAt?: Date;
};

export async function addEnquiry(pool: Pool, e: FixtureEnquiry): Promise<string> {
  const [r] = await pool<{ id: string }[]>`
    insert into public.enquiries (reference, kind, name, email, company, topic, subject, body, tenant_id, answers, handled_at, created_at)
    values (${e.reference}, ${e.kind ?? "contact"}, ${e.name}, ${e.email}, ${e.company ?? null}, ${e.topic ?? null},
      ${`Enquiry from ${e.name}`}, ${"We would like a new website."}, ${e.tenant ?? WNJO_TENANT},
      ${e.phone ? pool.json({ details: { phone: e.phone } } as never) : null},
      ${e.handled ? new Date() : null}::timestamptz, ${e.createdAt ?? new Date()}::timestamptz)
    returning id::text`;
  return r.id;
}
