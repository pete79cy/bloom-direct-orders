import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import NewOrderWizard, { type DuplicateSeed, type WizardMode } from './NewOrderWizard';
import type { Customer } from '@/types';

const CUSTOMER: Customer = {
  id: 'c1', legal_name: 'ΔΟΚΙΜΗ ΛΤΔ', trading_name: 'ΔΟΚΙΜΗ', email: null, phone: null, country: 'CY',
};
const PLANT = { id: 'p1', scientific_name: 'Lavandula angustifolia', common_name: 'Λεβάντα', status: 'active' };
const VARIANT = {
  id: 'v1', plant_id: 'p1', variant_code: 'LAVANDULA__P3', size_summary: 'P 3L',
  default_sell_price: 4.5, pot_volume_l: 3, status: 'active', default_vat_rate: 5,
};

vi.mock('@/lib/api', async (orig) => {
  const actual = await orig<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string) => {
      if (path.startsWith('/api/customers')) return [CUSTOMER];
      if (path.startsWith('/api/plants')) return [PLANT];
      if (path.startsWith('/api/variants')) return [VARIANT];
      return [];
    }),
  };
});

const SEED_LINE = { variant_id: 'v1', qty: 2, unit_price: 4.5, vat_rate: 5, description: '' };

function renderWizard(mode: WizardMode, duplicate: DuplicateSeed) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const path = mode === 'quote' ? '/quotes/new' : '/orders/new';
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[{ pathname: path, state: { duplicate } }]}>
        <NewOrderWizard mode={mode} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('NewOrderWizard', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  // «Νέα παραγγελία με αυτό» on the new-product page hands over a line but
  // no customer. The wizard used to jump to step 2 anyway and crash at
  // step 3, where the customer is read.
  it('starts at the customer step when a seeded draft has no customer', async () => {
    renderWizard('order', { customer: null, lines: [SEED_LINE] });

    expect(await screen.findByPlaceholderText('Αναζήτηση πελάτη')).toBeInTheDocument();
    expect(screen.queryByText('Ημερομηνία παράδοσης')).not.toBeInTheDocument();

    // Picking the customer resumes the normal sequence, seeded line intact.
    fireEvent.click(await screen.findByRole('button', { name: /ΔΟΚΙΜΗ/ }));
    expect(screen.getByText('Ημερομηνία παράδοσης')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Συνέχεια' }));
    expect(await screen.findByText('Λεβάντα')).toBeInTheDocument();
  });

  it('still jumps to the details step when the seeded draft has a customer', async () => {
    renderWizard('order', { customer: CUSTOMER, lines: [SEED_LINE], fromOrderNumber: 'ORD-1' });
    expect(await screen.findByText('Ημερομηνία παράδοσης')).toBeInTheDocument();
  });

  // The add button used to float at a fixed offset above a footer whose
  // height grows with the totals, so it covered the subtotal / VAT rows as
  // soon as a line existed. It now sits inside the footer itself, side by
  // side with «Συνέχεια» under the totals.
  it('puts «Προσθήκη φυτού» and «Συνέχεια» in one row of the step-3 footer, under the totals', async () => {
    renderWizard('order', { customer: CUSTOMER, lines: [SEED_LINE] });
    fireEvent.click(await screen.findByRole('button', { name: 'Συνέχεια' }));

    const footer = await screen.findByTestId('step3-footer');
    const add = within(footer).getByRole('button', { name: /Προσθήκη φυτού/ });
    const subtotal = within(footer).getByText('Υποσύνολο');
    const next = within(footer).getByRole('button', { name: 'Συνέχεια' });
    // One row: both buttons share a parent, add first, continue second.
    expect(add.parentElement).toBe(next.parentElement);
    expect(add.parentElement).toHaveStyle({ display: 'flex' });
    expect(add.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Totals come before the button row.
    expect(subtotal.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('labels the step-3 context chip by document type', async () => {
    const order = renderWizard('order', { customer: CUSTOMER, lines: [SEED_LINE] });
    fireEvent.click(await screen.findByRole('button', { name: 'Συνέχεια' }));
    expect(await screen.findByText('ΠΑΡΑΓΓΕΛΙΑ ΑΠΕΥΘΕΙΑΣ')).toBeInTheDocument();
    order.unmount();

    renderWizard('quote', { customer: CUSTOMER, lines: [SEED_LINE] });
    fireEvent.click(await screen.findByRole('button', { name: 'Συνέχεια' }));
    expect(await screen.findByText('ΠΡΟΣΦΟΡΑ')).toBeInTheDocument();
    expect(screen.queryByText('ΠΑΡΑΓΓΕΛΙΑ ΑΠΕΥΘΕΙΑΣ')).not.toBeInTheDocument();
  });
});
