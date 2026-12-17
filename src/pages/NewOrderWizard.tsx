import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, Search, Plus, Trash2, Tag, FileText, Edit3, Send,
} from 'lucide-react';
import MobileStepper from '@/components/MobileStepper';
import FullScreenSheet from '@/components/FullScreenSheet';
import QtyStepper from '@/components/QtyStepper';
import VariantCard from '@/components/VariantCard';
import PlantTile from '@/components/PlantTile';
import LeafMark from '@/components/LeafMark';
import NewCustomerSheet from '@/components/NewCustomerSheet';
import AddLineSheet, { type AddLineResult } from '@/components/AddLineSheet';
import {
  useCustomers, usePlants, useVariants, useCustomerPrices, useCreateDirectOrder,
  useSuppliers, useSupplierProducts, useSupplierPrices,
} from '@/lib/queries';
import { useQuoteSaver } from '@/hooks/useQuoteSaver';
import {
  buildNewQuotePayload, makeQuoteId, loadLastTerms, saveLastTerms, DEFAULT_VALIDITY_DAYS,
} from '@/lib/quote';
import { buildCostMap, marginPct } from '@/lib/supplier-cost';
import PriceInput from '@/components/PriceInput';
import { fmtEUR, fmtLongDate, isoToday, addDays } from '@/lib/format';
import { normalizeForSearch } from '@/lib/search';
import {
  pickPlantName, sizeDetailsString, fallbackVariantLabel,
} from '@/lib/plant-display';
import VatPicker from '@/components/VatPicker';
import {
  VAT_LABEL,
  vatBreakdown,
  coerceVatRate,
  type VatRate,
} from '@/lib/vat';
import { savePlantVatDefault } from '@/lib/vat-write-back';
import type { Customer, Plant, Variant, CustomerPrice } from '@/types';

const STEP_LABELS = ['Πελάτης', 'Στοιχεία', 'Γραμμές', 'Έλεγχος'];

// DraftLine moved to @/lib/draft-line so it can be tested + reused by the
// free-text-line flow (the wizard now supports adding plants that aren't
// in the catalogue; those carry an extra `draft: {name, size}` field).
import type { DraftLine, PriceSource } from '@/lib/draft-line';
import { draftLineToPayload, makeLocalDraftId } from '@/lib/draft-line';
import FreeTextLineSheet, { type FreeTextLineResult } from '@/components/FreeTextLineSheet';

/** 'order' creates a direct order (POST /api/direct-orders); 'quote'
 *  creates a Bloom quote (POST /api/quotes/save). Steps 1 and 3 (customer,
 *  lines) are shared verbatim; step 2 and the review CTA differ. */
export type WizardMode = 'order' | 'quote';

/** Shape of location.state.duplicate passed by the OrderDetail "Επανάληψη"
 *  button (and QuoteDetail "Αντίγραφο ως νέα"). Used to seed a fresh wizard
 *  draft from an existing order/quote without refetching anything. */
export interface DuplicateSeed {
  customer: Customer | null;
  lines: Array<{
    variant_id: string;
    qty: number;
    unit_price: number;
    vat_rate: number;
    description: string;
    /** Free-text (unmatched) quote line — becomes a free-text cart line. */
    draft?: { name: string; size: string };
  }>;
  fromOrderNumber?: string;
  fromQuoteNumber?: string;
}

export default function NewOrderWizard({ mode = 'order' }: { mode?: WizardMode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [step, setStep] = useState(0);
  const isQuote = mode === 'quote';

  // If we arrived via "Επανάληψη παραγγελίας", seed the initial state from
  // location.state.duplicate so the wizard opens with customer + lines
  // already populated. Delivery date stays fresh (3 days out) and notes
  // start empty — both belong to the NEW order's context, not the source's.
  const duplicate = (location.state as { duplicate?: DuplicateSeed } | null)?.duplicate ?? null;
  // A freshly-created customer handed in from AddCustomerPage ("Νέα
  // παραγγελία τώρα"). Unlike `duplicate` it carries no lines and shows no
  // "Επανάληψη" banner — it just preselects the customer and jumps to Step 2.
  const presetCustomer = (location.state as { presetCustomer?: Customer } | null)?.presetCustomer ?? null;

  const [customer, setCustomer] = useState<Customer | null>(duplicate?.customer ?? presetCustomer ?? null);
  const [deliveryDate, setDeliveryDate] = useState(addDays(isoToday(), 3));
  const [notes, setNotes] = useState('');
  // Quote-only header fields.
  const [issueDate, setIssueDate] = useState(isoToday());
  const [validUntil, setValidUntil] = useState(addDays(isoToday(), DEFAULT_VALIDITY_DAYS));
  const [terms, setTerms] = useState(() => (isQuote ? loadLastTerms() : ''));
  const [lines, setLines] = useState<DraftLine[]>(() =>
    (duplicate?.lines ?? []).map((l, i) => ({
      ...(l.draft ? { draft: l.draft } : {}),
      variant_id: l.draft ? makeLocalDraftId(i) : l.variant_id,
      qty: l.qty,
      unit_price: l.unit_price,
      // We can't reliably reclassify the price source on duplicate (the
      // customer's current price might differ from the historical line) —
      // mark all as 'override' so the user sees the honey-coloured ⚠️
      // indicator and audits before submitting.
      price_source: 'override' as PriceSource,
      vat_rate: (l.vat_rate === 5 || l.vat_rate === 19 ? l.vat_rate : 19) as VatRate,
      description: l.description || '',
    })),
  );

  const { data: customers = [] } = useCustomers();
  const { data: plants = [] } = usePlants();
  const { data: variants = [] } = useVariants();
  const { data: customerPrices = [] } = useCustomerPrices(customer?.id);
  const { data: suppliers = [] } = useSuppliers();
  const { data: supplierProducts = [] } = useSupplierProducts();
  const { data: supplierPrices = [] } = useSupplierPrices();

  // Map variant_id → supplier display name. When a variant has multiple
  // suppliers, the highest match_confidence wins; ties broken by name.
  // We compute once and pass down to step 3 + step 4.
  const supplierByVariant = useMemo(() => {
    const byId = new Map<string, string>();
    const supplierName = new Map(suppliers.map((s) => [s.id, s.trading_name || s.name]));
    const sorted = [...supplierProducts].sort((a, b) => b.match_confidence - a.match_confidence);
    for (const sp of sorted) {
      if (byId.has(sp.variant_id)) continue;
      const name = supplierName.get(sp.supplier_id) || sp.supplier_name_text;
      if (name) byId.set(sp.variant_id, name);
    }
    return byId;
  }, [supplierProducts, suppliers]);

  // Map variant_id → cheapest current cost. Used to show cost alongside
  // sell price so the user can judge margin while pricing.
  const costByVariant = useMemo(
    () => buildCostMap(supplierProducts, supplierPrices),
    [supplierProducts, supplierPrices],
  );

  // Duplicate-mode bootstrap: jump straight to Step 2 (Στοιχεία) when the
  // customer is preset, and surface a toast so the user knows this is a
  // duplicated draft. The dependency on `duplicate` runs this once on mount.
  useEffect(() => {
    if (duplicate) {
      const n = duplicate.lines.length;
      const from = duplicate.fromQuoteNumber ?? duplicate.fromOrderNumber;
      if (!duplicate.customer) {
        // Seeded lines without a customer («Νέα παραγγελία με αυτό» on the
        // new-product page): the sequence still starts at Step 1. Skipping
        // it left steps 3 and 4 with no customer to read, which crashed.
        toast.success(isQuote ? 'Νέα προσφορά · διάλεξε πελάτη' : 'Νέα παραγγελία · διάλεξε πελάτη', {
          description: n === 1 ? 'Το προϊόν είναι ήδη στις γραμμές.' : `${n} γραμμές είναι ήδη έτοιμες.`,
        });
        navigate(location.pathname, { replace: true, state: {} });
        return;
      }
      setStep(1);
      toast.success(
        from
          ? `${isQuote ? 'Αντίγραφο' : 'Επανάληψη'} ${from} · ${n} γραμμές`
          : `Επανάληψη παραγγελίας · ${n} γραμμές`,
        { description: 'Έλεγξε τις τιμές πριν την αποθήκευση.' },
      );
      // Clear location.state so a page reload doesn't re-trigger the seed.
      navigate(location.pathname, { replace: true, state: {} });
      return;
    }
    if (presetCustomer) {
      // Preselected customer from AddCustomerPage — jump to Step 2 with an
      // empty cart and no "Επανάληψη" banner.
      setStep(1);
      toast.success(`${isQuote ? 'Νέα προσφορά' : 'Νέα παραγγελία'} · ${presetCustomer.trading_name || presetCustomer.legal_name}`);
      navigate(location.pathname, { replace: true, state: {} });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Defensive: clear any leaked body-lock when the wizard mounts. If a
  // sheet on a previous screen failed to restore document.body.style
  // .overflow, the user would be unable to scroll any subsequent page.
  // Running this on the wizard's mount and unmount catches the leak.
  useEffect(() => {
    document.body.style.overflow = '';
    document.body.style.paddingRight = '';
    return () => {
      document.body.style.overflow = '';
      document.body.style.paddingRight = '';
    };
  }, []);

  // Re-price existing lines whenever customer prices land or change.
  useEffect(() => {
    if (!customer || customerPrices.length === 0) return;
    setLines((prev) =>
      prev.map((l) => {
        if (l.price_source !== 'default') return l; // user has overridden or already on customer
        const match = customerPrices.find((cp) => cp.variant_id === l.variant_id);
        if (!match) return l;
        return { ...l, unit_price: match.effective_unit_price, price_source: 'customer' };
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerPrices]);

  return (
    <div className="min-h-screen pb-24">
      <header className="px-4 pt-safe pt-4 pb-2 flex items-center gap-3">
        <button
          type="button"
          aria-label="Πίσω"
          onClick={() => (step === 0 ? navigate(-1) : setStep((s) => s - 1))}
          className="p-2 -m-2"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-semibold">{isQuote ? 'Νέα προσφορά' : 'Νέα παραγγελία'}</h1>
      </header>

      <MobileStepper steps={STEP_LABELS} current={step} />

      {step === 0 && (
        <Step1Customer
          customers={customers}
          selected={customer}
          onSelect={(c) => {
            setCustomer(c);
            setStep(1);
          }}
        />
      )}

      {step === 1 && isQuote && (
        <Step2QuoteDetails
          issueDate={issueDate}
          validUntil={validUntil}
          notes={notes}
          terms={terms}
          onIssueDateChange={setIssueDate}
          onValidUntilChange={setValidUntil}
          onNotesChange={setNotes}
          onTermsChange={setTerms}
          canContinue={!!issueDate && !!validUntil && validUntil >= issueDate}
          onContinue={() => setStep(2)}
        />
      )}

      {step === 1 && !isQuote && (
        <Step2Details
          deliveryDate={deliveryDate}
          notes={notes}
          onDeliveryDateChange={setDeliveryDate}
          onNotesChange={setNotes}
          canContinue={!!deliveryDate}
          onContinue={() => setStep(2)}
        />
      )}

      {step === 2 && (
        <Step3Lines
          customer={customer!}
          plants={plants}
          variants={variants}
          customerPrices={customerPrices}
          supplierByVariant={supplierByVariant}
          costByVariant={costByVariant}
          lines={lines}
          onChange={setLines}
          onContinue={() => setStep(3)}
          mode={mode}
        />
      )}

      {step === 3 && (
        <Step4Review
          mode={mode}
          customer={customer!}
          deliveryDate={deliveryDate}
          issueDate={issueDate}
          validUntil={validUntil}
          terms={terms}
          notes={notes}
          lines={lines}
          variants={variants}
          plants={plants}
          supplierByVariant={supplierByVariant}
        />
      )}
    </div>
  );
}

/* ---------- Step 1 — Customer ---------- */

interface Step1Props {
  customers: Customer[];
  selected: Customer | null;
  onSelect: (c: Customer) => void;
}

function Step1Customer({ customers, selected, onSelect }: Step1Props) {
  const [query, setQuery] = useState('');
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);

  // Refresh the customer list when entering step 1 — so a customer
  // created in bloom-crm desktop while the wizard was open is visible.
  // Runs once on mount; the local optimistic-update from
  // NewCustomerSheet handles in-wizard creations separately.
  const qc = useQueryClient();
  useEffect(() => {
    qc.invalidateQueries({ queryKey: ['customers'] });
  }, [qc]);

  const filtered = useMemo(() => {
    const q = normalizeForSearch(query.trim());
    if (!q) return customers;
    return customers.filter(
      (c) =>
        normalizeForSearch(c.trading_name).includes(q) ||
        normalizeForSearch(c.legal_name).includes(q),
    );
  }, [customers, query]);

  const trimmedQuery = query.trim();
  const noResults = trimmedQuery.length > 0 && filtered.length === 0;

  return (
    <div className="px-4 mt-3">
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-ios-ink-sec" />
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Αναζήτηση πελάτη"
          className="w-full h-11 pl-10 pr-4 rounded-xl bg-white border border-gray-200 text-base"
        />
      </div>

      {/* Quick action — "Create customer «<query>»" appears only when the
          search has produced no matches; pre-fills trading_name from the
          query. This is the fast path: type the name, no match → tap. */}
      {noResults && (
        <button
          type="button"
          onClick={() => setNewCustomerOpen(true)}
          className="ios-tap"
          style={{
            width: '100%',
            marginTop: 12,
            padding: '14px 16px',
            background: 'var(--sage-50)',
            border: '1px solid rgba(63,107,92,0.20)',
            borderRadius: 14,
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            color: 'var(--sage-700)',
            textAlign: 'left',
          }}
        >
          <span
            style={{
              width: 32,
              height: 32,
              borderRadius: 999,
              background: 'var(--sage-700)',
              color: 'var(--cream-50)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Plus size={16} strokeWidth={2.25} />
          </span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <p style={{ fontSize: 14, fontWeight: 500, color: 'var(--sage-800)' }}>
              Δημιουργία πελάτη
            </p>
            <p
              style={{
                fontSize: 12,
                color: 'var(--ink-500)',
                marginTop: 2,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              «{trimmedQuery}»
            </p>
          </span>
        </button>
      )}

      {/* Always-visible "Νέος πελάτης" entry when the search is empty —
          keeps the new-customer flow one tap away even before typing. */}
      {!trimmedQuery && customers.length > 0 && (
        <button
          type="button"
          onClick={() => setNewCustomerOpen(true)}
          className="ios-tap"
          style={{
            width: '100%',
            marginTop: 12,
            padding: '12px 14px',
            background: '#fff',
            border: '1px dashed rgba(63,107,92,0.30)',
            borderRadius: 12,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            color: 'var(--sage-700)',
            textAlign: 'left',
            fontSize: 14,
            fontWeight: 500,
          }}
        >
          <Plus size={14} strokeWidth={2} color="var(--sage-700)" />
          Νέος πελάτης
        </button>
      )}

      <ul className="mt-3 bg-white rounded-xl divide-y divide-gray-100">
        {filtered.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              onClick={() => onSelect(c)}
              className={
                'w-full text-left px-4 py-3 ' + (selected?.id === c.id ? 'bg-blue-50' : '')
              }
            >
              <p className="font-medium">{c.trading_name || c.legal_name}</p>
              {c.trading_name && c.legal_name !== c.trading_name && (
                <p className="text-xs text-ios-ink-sec">{c.legal_name}</p>
              )}
            </button>
          </li>
        ))}
      </ul>

      <NewCustomerSheet
        open={newCustomerOpen}
        onClose={() => setNewCustomerOpen(false)}
        initialTradingName={trimmedQuery}
        onCreated={(customer) => {
          setNewCustomerOpen(false);
          setQuery('');
          onSelect(customer);   // auto-select + advances to step 2
        }}
      />
    </div>
  );
}

/* ---------- Step 2 — Details ---------- */

interface Step2Props {
  deliveryDate: string;
  notes: string;
  canContinue: boolean;
  onDeliveryDateChange: (v: string) => void;
  onNotesChange: (v: string) => void;
  onContinue: () => void;
}

function Step2Details({
  deliveryDate,
  notes,
  canContinue,
  onDeliveryDateChange,
  onNotesChange,
  onContinue,
}: Step2Props) {
  return (
    <div className="px-4 mt-3 space-y-4">
      <label className="block">
        <span className="text-sm text-ios-ink-sec mb-1 block">Ημερομηνία παράδοσης</span>
        <input
          type="date"
          required
          min={isoToday()}
          value={deliveryDate}
          onChange={(e) => onDeliveryDateChange(e.target.value)}
          className="w-full h-12 px-4 rounded-xl bg-white border border-gray-200 text-base"
        />
      </label>

      <label className="block">
        <span className="text-sm text-ios-ink-sec mb-1 block">Σημειώσεις (προαιρετικό)</span>
        <textarea
          rows={3}
          value={notes}
          onChange={(e) => onNotesChange(e.target.value)}
          className="w-full px-4 py-3 rounded-xl bg-white border border-gray-200 text-base"
        />
      </label>

      <button
        type="button"
        disabled={!canContinue}
        onClick={onContinue}
        className="w-full h-12 rounded-xl bg-ios-tint text-white font-medium disabled:opacity-50"
      >
        Συνέχεια
      </button>
    </div>
  );
}

/* ---------- Step 2 (quote) — Issue date, validity, terms ---------- */

interface Step2QuoteProps {
  issueDate: string;
  validUntil: string;
  notes: string;
  terms: string;
  canContinue: boolean;
  onIssueDateChange: (v: string) => void;
  onValidUntilChange: (v: string) => void;
  onNotesChange: (v: string) => void;
  onTermsChange: (v: string) => void;
  onContinue: () => void;
}

const VALIDITY_PRESETS = [15, 30, 60];

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 86_400_000);
}

function Step2QuoteDetails({
  issueDate, validUntil, notes, terms, canContinue,
  onIssueDateChange, onValidUntilChange, onNotesChange, onTermsChange, onContinue,
}: Step2QuoteProps) {
  const span = issueDate && validUntil ? daysBetween(issueDate, validUntil) : null;
  return (
    <div className="px-4 mt-3 space-y-4">
      <label className="block">
        <span className="text-sm text-ios-ink-sec mb-1 block">Ημερομηνία έκδοσης</span>
        <input
          id="quote-issue-date"
          type="date"
          required
          value={issueDate}
          onChange={(e) => onIssueDateChange(e.target.value)}
          className="w-full h-12 px-4 rounded-xl bg-white border border-gray-200 text-base"
        />
      </label>

      <div>
        <label className="block">
          <span className="text-sm text-ios-ink-sec mb-1 block">Ισχύει έως</span>
          <input
            id="quote-valid-until"
            type="date"
            required
            min={issueDate}
            value={validUntil}
            onChange={(e) => onValidUntilChange(e.target.value)}
            className="w-full h-12 px-4 rounded-xl bg-white border border-gray-200 text-base"
          />
        </label>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          {VALIDITY_PRESETS.map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => onValidUntilChange(addDays(issueDate, d))}
              className={`chip ${span === d ? 'chip-active' : ''}`}
              style={{ minHeight: 36, padding: '0 12px', fontSize: 13 }}
            >
              {d} ημέρες
            </button>
          ))}
        </div>
        {validUntil && issueDate && validUntil < issueDate && (
          <p style={{ fontSize: 12, color: 'var(--clay)', marginTop: 6 }}>
            Η ισχύς πρέπει να λήγει μετά την ημερομηνία έκδοσης.
          </p>
        )}
      </div>

      <label className="block">
        <span className="text-sm text-ios-ink-sec mb-1 block">Όροι (προαιρετικό)</span>
        <textarea
          id="quote-terms"
          rows={3}
          value={terms}
          onChange={(e) => onTermsChange(e.target.value)}
          placeholder="π.χ. Τιμές χωρίς μεταφορικά. Πληρωμή 30 ημέρες."
          className="w-full px-4 py-3 rounded-xl bg-white border border-gray-200 text-base"
        />
      </label>

      <label className="block">
        <span className="text-sm text-ios-ink-sec mb-1 block">Σημειώσεις (προαιρετικό)</span>
        <textarea
          id="quote-notes"
          rows={2}
          value={notes}
          onChange={(e) => onNotesChange(e.target.value)}
          className="w-full px-4 py-3 rounded-xl bg-white border border-gray-200 text-base"
        />
      </label>

      <button
        type="button"
        disabled={!canContinue}
        onClick={onContinue}
        className="w-full h-12 rounded-xl bg-ios-tint text-white font-medium disabled:opacity-50"
      >
        Συνέχεια
      </button>
    </div>
  );
}

/* ---------- Step 3 — Lines ---------- */

/** Step-3 footer height before it is measured (two VAT rows + total + the
 *  button row). Only used for the first paint and in tests. */
const FOOTER_FALLBACK_HEIGHT = 210;

interface Step3Props {
  customer: Customer;
  plants: Plant[];
  variants: Variant[];
  customerPrices: CustomerPrice[];
  supplierByVariant: Map<string, string>;
  costByVariant: Map<string, number>;
  lines: DraftLine[];
  onChange: (lines: DraftLine[]) => void;
  onContinue: () => void;
  mode: WizardMode;
}

function Step3Lines({
  customer, plants, variants, customerPrices, supplierByVariant, costByVariant,
  lines, onChange, onContinue, mode,
}: Step3Props) {
  const docNoun = mode === 'quote' ? 'την προσφορά' : 'την παραγγελία';
  const [sheetOpen, setSheetOpen] = useState(false);
  const [query, setQuery] = useState('');
  // The variant currently being configured in the AddLineSheet. null = closed.
  const [configuringVariant, setConfiguringVariant] = useState<Variant | null>(null);
  // FreeTextLineSheet open state. Triggered by tapping "+ Νέο φυτό εκτός
  // καταλόγου" at the bottom of sparse search results.
  const [freeTextOpen, setFreeTextOpen] = useState(false);

  // The fixed footer changes height with the totals (none / one / two VAT
  // rows), so the list's bottom padding follows its measured height —
  // otherwise the last line card ends up hidden behind it.
  const footerRef = useRef<HTMLDivElement | null>(null);
  const [footerHeight, setFooterHeight] = useState(FOOTER_FALLBACK_HEIGHT);
  useLayoutEffect(() => {
    const el = footerRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.offsetHeight;
      if (h > 0) setFooterHeight(h);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // When the user opens the plant-search sheet, invalidate the cached
  // catalog so a freshly-created plant/variant in the bloom-crm desktop
  // app shows up immediately. Without this, TanStack Query's 10-min
  // staleTime means the user can't find plants they just added.
  const qc = useQueryClient();
  useEffect(() => {
    if (!sheetOpen) return;
    qc.invalidateQueries({ queryKey: ['plants'] });
    qc.invalidateQueries({ queryKey: ['variants'] });
    qc.invalidateQueries({ queryKey: ['suppliers'] });
    qc.invalidateQueries({ queryKey: ['supplier-products'] });
    qc.invalidateQueries({ queryKey: ['supplier-prices'] });
    if (customer?.id) {
      qc.invalidateQueries({ queryKey: ['customer-prices', customer.id] });
    }
  }, [sheetOpen, qc, customer?.id]);

  const variantsWithPlant = useMemo(
    () =>
      variants.map((v) => {
        const p = plants.find((x) => x.id === v.plant_id);
        const { primary, secondary } = pickPlantName(p ?? null);
        const cleanedSize = sizeDetailsString({
          pot_volume_l: v.pot_volume_l,
          height_min_cm: v.height_min_cm,
          height_max_cm: v.height_max_cm,
          girth_min_cm: v.girth_min_cm,
          girth_max_cm: v.girth_max_cm,
        }) ?? '';
        const supplier = supplierByVariant.get(v.id) ?? null;
        return {
          variant: v,
          plant: p,
          supplier,
          // Stored label used by LineRow (added lines) — common first,
          // then scientific, then size meta. Falls back if no plant data.
          label: [primary === 'Φυτό' ? fallbackVariantLabel(v.variant_code) : primary, secondary, cleanedSize]
            .filter(Boolean)
            .join(' · '),
          // Search includes Greek + Latin + SKU + size + supplier so any
          // search term hits.
          // Diacritic-insensitive: operators search without tonos and
          // still match "Λεβάντα" / "Δάφνη" / etc.
          searchBlob: normalizeForSearch(
            `${primary} ${secondary ?? ''} ${p?.common_name ?? ''} ${v.variant_code} ${cleanedSize} ${supplier ?? ''}`,
          ),
        };
      }),
    [variants, plants, supplierByVariant],
  );

  const filtered = useMemo(() => {
    const q = normalizeForSearch(query.trim());
    const base = q
      ? variantsWithPlant.filter((x) => x.searchBlob.includes(q))
      : variantsWithPlant;
    // Sort draft variants to the bottom so they don't crowd out canonical
    // matches. Within each group, preserve the source order (catalogue's
    // natural ordering for actives, creation-time for drafts).
    const sorted = [...base].sort((a, b) => {
      const aDraft = a.variant.status === 'draft' ? 1 : 0;
      const bDraft = b.variant.status === 'draft' ? 1 : 0;
      return aDraft - bDraft;
    });
    return sorted.slice(0, 50);
  }, [variantsWithPlant, query]);

  // Net subtotal, VAT breakdown, and grand total — single source of truth
  // used by the footer (here) and the review step.
  const subtotal = lines.reduce((s, l) => s + l.qty * l.unit_price, 0);
  const totalsBreakdown = vatBreakdown(
    lines.map((l) => ({ net: l.qty * l.unit_price, vat_rate: l.vat_rate })),
  );
  const vatTotal = totalsBreakdown.reduce((s, r) => s + r.amount, 0);
  const grandTotal = subtotal + vatTotal;

  function priceForVariant(variantId: string, fallback: number | null): { price: number; source: PriceSource } {
    const cp = customerPrices.find((x) => x.variant_id === variantId);
    if (cp) return { price: cp.effective_unit_price, source: 'customer' };
    return { price: fallback ?? 0, source: 'default' };
  }

  /**
   * The + button on a VariantCard. Two paths:
   *  - Variant already in cart → toast, do nothing else
   *  - New variant → open the AddLineSheet to configure price/qty/VAT
   * The actual line is appended only after commit from the sheet.
   */
  function requestAddLine(v: Variant) {
    if (lines.some((l) => l.variant_id === v.id)) {
      toast.message(mode === 'quote' ? 'Ήδη στην προσφορά' : 'Ήδη στην παραγγελία');
      return;
    }
    setConfiguringVariant(v);
  }

  /** Commit handler — fired by AddLineSheet when user taps "Προσθήκη". */
  function commitConfiguredLine(result: AddLineResult) {
    const v = configuringVariant;
    if (!v) return;
    const { source } = priceForVariant(v.id, v.default_sell_price);
    // If the user typed a different price than the seeded one, the line is
    // 'override'; if they kept the customer-specific price, source stays
    // 'customer'; otherwise it's the default catalogue price.
    const finalSource: PriceSource = result.priceOverridden ? 'override' : source;
    const next: DraftLine = {
      variant_id: v.id,
      qty: result.qty,
      unit_price: result.unit_price,
      price_source: finalSource,
      vat_rate: result.vat_rate,
      description: result.description,
    };
    onChange([...lines, next]);
    if (v.plant_id && result.vat_rate !== coerceVatRate(v.default_vat_rate)) {
      savePlantVatDefault(v.plant_id, result.vat_rate);
    }
    setConfiguringVariant(null);
    // Leave the search sheet open with its query — user can keep adding.
  }

  /** Commit handler — fired by FreeTextLineSheet when the rep adds a
   *  free-text (uncatalogued) line. Appends a DraftLine with .draft set;
   *  draftLineToPayload will emit {draft: {name, size}} at submit time
   *  so the server creates plants+variants rows with status='draft'. */
  function commitFreeTextLine(result: FreeTextLineResult) {
    const next: DraftLine = {
      variant_id: makeLocalDraftId(lines.length),
      qty: result.qty,
      unit_price: result.unit_price,
      price_source: 'override',
      vat_rate: result.vat_rate,
      description: result.description,
      draft: { name: result.name, size: result.size },
    };
    onChange([...lines, next]);
    setFreeTextOpen(false);
    // Close the underlying plant-search sheet too — the rep just added
    // their off-catalogue line, they're done searching for this round.
    setSheetOpen(false);
    setQuery('');
  }

  function updateLine(variantId: string, patch: Partial<DraftLine>) {
    onChange(lines.map((l) => (l.variant_id === variantId ? { ...l, ...patch } : l)));
    if (patch.vat_rate !== undefined) {
      const v = variants.find((x) => x.id === variantId);
      if (v?.plant_id) {
        savePlantVatDefault(v.plant_id, patch.vat_rate);
      }
    }
  }

  function removeLine(variantId: string) {
    onChange(lines.filter((l) => l.variant_id !== variantId));
  }

  return (
    <div className="px-4 mt-3" style={{ paddingBottom: footerHeight + 16 }}>
      {/* Customer + delivery context chip */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '10px 14px',
          background: 'var(--sage-50)',
          borderRadius: 12,
          border: '1px solid rgba(63,107,92,0.15)',
          marginBottom: 18,
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ fontSize: 13, fontWeight: 500 }}>
            {customer.trading_name || customer.legal_name}
          </p>
          <p
            className="font-mono-meta"
            style={{ fontSize: 10, color: 'var(--ink-500)', marginTop: 2, letterSpacing: '0.06em', textTransform: 'uppercase' }}
          >
            {mode === 'quote' ? 'ΠΡΟΣΦΟΡΑ' : 'ΠΑΡΑΓΓΕΛΙΑ ΑΠΕΥΘΕΙΑΣ'}
          </p>
        </div>
      </div>

      <div className="folio mb-2.5">
        <span className="folio-num">{String(lines.length).padStart(2, '0')}</span>
        <span>γραμμές</span>
      </div>

      {lines.length === 0 ? (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            padding: '32px 20px 24px',
            textAlign: 'center',
          }}
        >
          <div
            aria-hidden="true"
            style={{
              width: 56,
              height: 56,
              borderRadius: 999,
              background: 'var(--cream-200)',
              color: 'var(--sage-700)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: 12,
            }}
          >
            <LeafMark size={28} />
          </div>
          <p
            className="font-display"
            style={{
              fontStyle: 'italic',
              fontSize: 16,
              color: 'var(--ink-700)',
              marginBottom: 4,
            }}
          >
            Καμία γραμμή ακόμη
          </p>
          <p style={{ fontSize: 12, color: 'var(--ink-500)', maxWidth: 240, lineHeight: 1.45 }}>
            Πάτα <strong style={{ color: 'var(--sage-700)' }}>+ Προσθήκη φυτού</strong> για να αρχίσεις {docNoun}.
          </p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {lines.map((l) => {
            const meta = variantsWithPlant.find((v) => v.variant.id === l.variant_id);
            return (
              <LineRow
                key={l.variant_id}
                line={l}
                plant={meta?.plant}
                supplier={meta?.supplier ?? null}
                variant={meta?.variant}
                cost={costByVariant.get(l.variant_id) ?? null}
                onUpdate={(patch) => updateLine(l.variant_id, patch)}
                onRemove={() => removeLine(l.variant_id)}
              />
            );
          })}
        </div>
      )}

      {/* One fixed footer: totals on top, then «Προσθήκη φυτού» and
          «Συνέχεια» side by side. The add button used to float on its own
          at a hard-coded 145px above the bottom, which only cleared the
          footer while it was empty — once a line existed the totals made
          the footer taller and the button covered the subtotal / VAT rows.
          Inside the footer's own flow it can't overlap them, whatever the
          number of VAT rows; sharing a row with «Συνέχεια» keeps the footer
          short so more of the line list stays visible. */}
      <div
        ref={footerRef}
        data-testid="step3-footer"
        className="fixed bottom-0 inset-x-0 pb-safe z-10"
        style={{ background: '#fff', borderTop: '1px solid rgba(63,75,70,0.10)', padding: '14px 20px 16px' }}
      >
        {totalsBreakdown.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            {/* Subtotal */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--ink-500)' }}>Υποσύνολο</span>
              <span className="font-mono-meta" style={{ fontSize: 13, color: 'var(--ink-700)' }}>
                {fmtEUR(subtotal)}
              </span>
            </div>
            {/* VAT rows — one per rate present */}
            {totalsBreakdown.map((row) => (
              <div
                key={row.rate}
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}
              >
                <span style={{ fontSize: 12, color: 'var(--ink-500)' }}>{VAT_LABEL[row.rate]}</span>
                <span className="font-mono-meta" style={{ fontSize: 13, color: 'var(--ink-700)' }}>
                  {fmtEUR(row.amount)}
                </span>
              </div>
            ))}
            {/* Hairline */}
            <div className="hairline" style={{ margin: '8px 0' }} />
            {/* Grand total */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
              <span className="text-eyebrow">Σύνολο</span>
              <span className="font-mono-meta" style={{ fontSize: 22, fontWeight: 500, color: 'var(--sage-800)' }}>
                {fmtEUR(grandTotal)}
              </span>
            </div>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => setSheetOpen(true)}
            className="btn-secondary ios-tap"
            style={{ flex: 1.35, minWidth: 0, whiteSpace: 'nowrap' }}
          >
            <Plus className="w-4 h-4" strokeWidth={1.75} color="var(--sage-700)" style={{ flexShrink: 0 }} />
            Προσθήκη φυτού
          </button>
          <button
            type="button"
            disabled={lines.length === 0}
            onClick={onContinue}
            className="btn-primary ios-tap"
            style={{ flex: 1, minWidth: 0, height: 48 }}
          >
            Συνέχεια
          </button>
        </div>
      </div>

      <FullScreenSheet open={sheetOpen} onClose={() => { setSheetOpen(false); setQuery(''); }}>
        {/* Header — close button + breadcrumb + display title */}
        <div
          className="pt-safe"
          style={{
            padding: '14px 16px 14px',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            borderBottom: '1px solid rgba(63,75,70,0.06)',
          }}
        >
          <button
            type="button"
            aria-label="Κλείσιμο"
            onClick={() => { setSheetOpen(false); setQuery(''); }}
            className="ios-tap"
            style={{
              width: 36, height: 36, borderRadius: 999,
              background: 'rgba(63,75,70,0.06)',
              color: 'var(--ink-700)',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 14 14">
              <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="text-eyebrow" style={{ fontSize: 9, marginBottom: 1 }}>
              Βήμα 3 · Γραμμές
            </div>
            <h3
              className="font-display"
              style={{ fontStyle: 'italic', fontSize: 19, color: 'var(--sage-800)', lineHeight: 1.1 }}
            >
              Προσθήκη φυτού
            </h3>
          </div>

          {/* Manual refresh — for when the user just added a plant in
              the desktop CRM and wants to force-pull while the sheet is
              already open. The cache-on-open + window-focus refetches
              cover most cases; this is the explicit escape hatch. */}
          <button
            type="button"
            aria-label="Ανανέωση καταλόγου"
            onClick={() => {
              qc.invalidateQueries({ queryKey: ['plants'] });
              qc.invalidateQueries({ queryKey: ['variants'] });
              qc.invalidateQueries({ queryKey: ['suppliers'] });
              qc.invalidateQueries({ queryKey: ['supplier-products'] });
              qc.invalidateQueries({ queryKey: ['supplier-prices'] });
              toast.message('Ανανεωμένος κατάλογος');
            }}
            className="ios-tap"
            style={{
              width: 36, height: 36, borderRadius: 999,
              background: 'rgba(63,75,70,0.06)',
              color: 'var(--sage-700)',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M2.5 8a5.5 5.5 0 0 1 9.4-3.9M13.5 8a5.5 5.5 0 0 1-9.4 3.9M11.5 2v3h-3M4.5 14v-3h3"
                stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>

        {/* Sage-bordered focused search input */}
        <div style={{ padding: '12px 16px 0', position: 'relative' }}>
          <Search
            className="absolute pointer-events-none"
            style={{ left: 30, top: 27, color: 'var(--sage-700)' }}
            size={16}
          />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Αναζήτηση φυτού…"
            style={{
              width: '100%', height: 46, paddingLeft: 40, paddingRight: 40,
              background: '#fff',
              border: '1.5px solid var(--sage-400)',
              boxShadow: '0 0 0 4px rgba(63,107,92,0.10)',
              borderRadius: 12, fontSize: 16, outline: 'none',
            }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Καθαρισμός"
              style={{
                position: 'absolute', right: 24, top: 26,
                width: 22, height: 22, borderRadius: 999,
                background: 'rgba(63,75,70,0.18)',
                color: '#fff', fontSize: 12, fontWeight: 600,
                display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              ×
            </button>
          )}
        </div>

        {/* Folio counter row */}
        <div style={{ padding: '14px 16px 6px' }}>
          <div className="folio">
            {filtered.length > 0 && (
              <span className="folio-num">{String(filtered.length).padStart(2, '0')}</span>
            )}
            <span>{filtered.length > 0 ? 'αποτελέσματα' : 'πληκτρολόγησε για αναζήτηση'}</span>
            {query && (
              <span style={{ marginLeft: 'auto', color: 'var(--ink-300)', textTransform: 'none', letterSpacing: 0 }}>
                για «{query}»
              </span>
            )}
          </div>
        </div>

        {/* Scrollable results — flex:1 so it absorbs all the space above the keyboard */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '6px 16px 24px', minHeight: 0 }}>
          {filtered.length === 0 ? (
            <div style={{ padding: '64px 16px', textAlign: 'center' }}>
              <div style={{ display: 'inline-flex', color: 'var(--sage-300)', marginBottom: 12 }}>
                <LeafMark size={48} />
              </div>
              <p className="font-display" style={{ fontStyle: 'italic', color: 'var(--ink-500)', fontSize: 20 }}>
                Κανένα φυτό
              </p>
              <p style={{ fontSize: 13, color: 'var(--ink-300)', marginTop: 4 }}>
                Δοκίμασε άλλη αναζήτηση
              </p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {filtered.map((x) => (
                <VariantCard
                  key={x.variant.id}
                  variant={x.variant}
                  plant={x.plant}
                  supplier={x.supplier}
                  customerPrice={
                    customerPrices.find((cp) => cp.variant_id === x.variant.id)?.effective_unit_price
                  }
                  cost={costByVariant.get(x.variant.id) ?? null}
                  added={lines.some((l) => l.variant_id === x.variant.id)}
                  onAdd={() => requestAddLine(x.variant)}
                />
              ))}
            </div>
          )}

          {/* Free-text fallback — appears when the search query is non-trivial
              AND results are sparse. Hidden when the rep is just browsing
              (many matches) to avoid accidental taps. The query is echoed
              into the link label so the rep doesn't retype it. */}
          {query.trim().length >= 2 && filtered.length < 5 && (
            <button
              type="button"
              onClick={() => setFreeTextOpen(true)}
              className="ios-tap"
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: 4,
                width: '100%',
                padding: '14px 16px',
                marginTop: 12,
                background: 'rgba(214,161,78,0.06)',
                border: '1px dashed rgba(214,161,78,0.35)',
                borderRadius: 14,
                textAlign: 'left',
                color: 'var(--ink-700)',
              }}
            >
              <div className="text-eyebrow" style={{ fontSize: 9, color: 'var(--honey)' }}>
                Εκτός καταλόγου
              </div>
              <div style={{ fontSize: 14, fontWeight: 500 }}>
                + Νέο φυτό: «{query.trim()}»
              </div>
              <div style={{ fontSize: 11, color: 'var(--ink-500)' }}>
                Το όνομα μπαίνει αυτόματα στη φόρμα.
              </div>
            </button>
          )}
        </div>
      </FullScreenSheet>

      {/* Configure-line sheet — opens above the search modal when the user
          taps + on a not-yet-added variant. Commits via onAdd → appends to
          lines, closes itself, leaves the search modal as it was. */}
      <AddLineSheet
        addLabel={mode === 'quote' ? 'Προσθήκη στην προσφορά' : undefined}
        open={configuringVariant !== null}
        variant={configuringVariant}
        plant={configuringVariant ? plants.find((p) => p.id === configuringVariant.plant_id) : undefined}
        supplier={configuringVariant ? supplierByVariant.get(configuringVariant.id) : null}
        cost={configuringVariant ? (costByVariant.get(configuringVariant.id) ?? null) : null}
        customerPrice={
          configuringVariant
            ? customerPrices.find((cp) => cp.variant_id === configuringVariant.id)?.effective_unit_price
            : null
        }
        onClose={() => setConfiguringVariant(null)}
        onAdd={commitConfiguredLine}
      />

      {/* Free-text-line sheet — opens above the search modal when the rep
          taps "+ Νέο φυτό εκτός καταλόγου". Pre-fills the Όνομα input
          with the search query. Commit appends a DraftLine with .draft
          set; the server creates plants+variants rows with status='draft'
          during the order submit transaction. */}
      <FreeTextLineSheet
        addLabel={mode === 'quote' ? 'Προσθήκη στην προσφορά' : undefined}
        open={freeTextOpen}
        initialName={query.trim()}
        onClose={() => setFreeTextOpen(false)}
        onAdd={commitFreeTextLine}
      />
    </div>
  );
}

interface LineRowProps {
  line: DraftLine;
  plant: Plant | undefined;
  variant: Variant | undefined;
  supplier: string | null;
  cost: number | null;
  onUpdate: (patch: Partial<DraftLine>) => void;
  onRemove: () => void;
}

function LineRow({ line, plant, variant, supplier, cost, onUpdate, onRemove }: LineRowProps) {
  // A line is "draft" in two situations:
  //   1. Locally just-typed via FreeTextLineSheet — line.draft is set
  //      (variant lookup will fail because the variant doesn't exist yet
  //      server-side).
  //   2. Catalogue-reused — variant.status === 'draft' (the rep tapped (+)
  //      on a draft VariantCard from a previous order). Variant lookup
  //      succeeds and rendering should still flag the draft state.
  const isDraft = !!line.draft || variant?.status === 'draft';
  const draftName = line.draft?.name ?? '';
  const draftSize = line.draft?.size ?? '';

  const { primary, secondary } = pickPlantName(plant ?? null);
  const displayPrimary = line.draft
    ? draftName
    : primary === 'Φυτό'
      ? fallbackVariantLabel(variant?.variant_code)
      : primary;
  const size = line.draft
    ? (draftSize || null)
    : variant
      ? sizeDetailsString({
          pot_volume_l: variant.pot_volume_l,
          height_min_cm: variant.height_min_cm,
          height_max_cm: variant.height_max_cm,
          girth_min_cm: variant.girth_min_cm,
          girth_max_cm: variant.girth_max_cm,
        })
      : null;
  const tileLabel = isDraft
    ? 'DRFT'
    : (plant?.scientific_name?.split(/\s+/)[0] ?? variant?.variant_code.split('__')[0] ?? 'PLNT')
        .slice(0, 4)
        .toUpperCase();

  const PriceIcon =
    line.price_source === 'customer' ? Tag : line.price_source === 'override' ? Edit3 : FileText;
  const priceColor =
    line.price_source === 'customer' ? 'var(--sage-700)' :
    line.price_source === 'override' ? 'var(--honey)' : 'var(--ink-500)';
  const priceLabel =
    line.price_source === 'customer' ? 'τιμή πελάτη' :
    line.price_source === 'override' ? 'override' : 'βασική τιμή';

  return (
    <div
      style={{
        background: '#fff',
        borderRadius: 16,
        padding: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        boxShadow: 'var(--shadow-card)',
      }}
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <PlantTile label={tileLabel} size={56} />
        <div style={{ flex: 1, minWidth: 0 }}>
          {/* Primary — Greek common name (or promoted scientific) */}
          <p
            style={{
              fontSize: 16,
              fontWeight: 600,
              color: 'var(--ink-900)',
              lineHeight: 1.3,
            }}
          >
            {displayPrimary}
          </p>
          {/* Secondary — scientific Latin in italic */}
          {secondary && (
            <p
              style={{
                fontStyle: 'italic',
                fontSize: 13,
                color: 'var(--ink-500)',
                marginTop: 1,
                lineHeight: 1.35,
              }}
            >
              {secondary}
            </p>
          )}
          {/* Eyebrow — ΠΡΟΧΕΙΡΟ badge wins over supplier when the line is
              a draft (either freshly-typed via FreeTextLineSheet OR a
              catalogue row whose status='draft' the rep is reusing). */}
          {isDraft ? (
            <p
              className="text-eyebrow"
              style={{
                fontSize: 9,
                marginTop: 5,
                color: 'var(--clay)',
                letterSpacing: '0.15em',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <span aria-hidden="true">⚠</span> ΠΡΟΧΕΙΡΟ — ΕΚΤΟΣ ΚΑΤΑΛΟΓΟΥ
            </p>
          ) : supplier ? (
            <p
              style={{
                fontSize: 12,
                marginTop: 5,
                color: 'var(--ink-500)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {supplier}
            </p>
          ) : null}
          {/* Size */}
          {size && (
            <p
              style={{
                fontSize: 13,
                color: 'var(--ink-700)',
                marginTop: supplier ? 2 : 5,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {size}
            </p>
          )}
        </div>
        <button
          type="button"
          aria-label="Διαγραφή"
          onClick={onRemove}
          style={{ color: 'var(--ink-300)', padding: 4, marginTop: -2, flexShrink: 0 }}
        >
          <Trash2 size={14} />
        </button>
      </div>

      {/* Per-line note (description) — shown only when set. The 💬 marker
          makes it scannable in a long line list so the warehouse picker
          knows immediately which lines have special instructions. */}
      {line.description && line.description.trim()
        && line.description.trim().toLowerCase() !== displayPrimary.trim().toLowerCase() && (
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 6,
            padding: '8px 10px',
            background: 'var(--cream-200)',
            borderRadius: 10,
            marginTop: 2,
          }}
        >
          <span style={{ fontSize: 12, lineHeight: 1.2, marginTop: 1 }} aria-hidden="true">💬</span>
          <p style={{ fontSize: 13, color: 'var(--ink-700)', lineHeight: 1.4, flex: 1 }}>
            {line.description}
          </p>
        </div>
      )}

      {/* Price area — Cost (read-only) + Sell (editable input) side by side
          for catalogue lines. Drafts have no supplier cost, so the cost
          column is suppressed and the sell input takes the full width. */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isDraft ? '1fr' : '1fr 1.2fr',
          gap: 12,
          marginTop: 4,
          paddingTop: 12,
          borderTop: '1px dashed rgba(63,75,70,0.10)',
        }}
      >
        {/* Cost column — hidden for drafts (no supplier cost exists). */}
        {!isDraft && (
          <div>
            <div className="text-eyebrow" style={{ fontSize: 9, marginBottom: 4 }}>
              Κόστος
            </div>
            {cost != null ? (
              <>
                <div
                  style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink-700)', fontVariantNumeric: 'tabular-nums' }}
                >
                  {fmtEUR(cost)}
                </div>
                {(() => {
                  const m = marginPct(line.unit_price, cost);
                  if (m == null) return null;
                  const isLoss = m < 0;
                  const isThin = !isLoss && m < 15;
                  const color = isLoss ? 'var(--clay)' : isThin ? 'var(--honey)' : 'var(--sage-600)';
                  return (
                    <div
                      style={{ fontSize: 12, color, marginTop: 3, fontWeight: 600 }}
                    >
                      {m >= 0 ? '+' : ''}{m.toFixed(0)}% margin
                    </div>
                  );
                })()}
              </>
            ) : (
              <div
                style={{
                  fontSize: 13,
                  color: 'var(--ink-300)',
                  fontFamily: 'var(--font-mono)',
                }}
              >
                —
              </div>
            )}
          </div>
        )}

        {/* Sell column — actual input */}
        <div>
          <div className="text-eyebrow" style={{ fontSize: 9, marginBottom: 4 }}>
            Τιμή πώλησης
          </div>
          <PriceInput
            value={line.unit_price}
            onChange={(v) =>
              onUpdate({
                unit_price: v,
                price_source: line.price_source === 'customer' && v === line.unit_price
                  ? 'customer'
                  : 'override',
              })
            }
            hint={priceLabel}
            hintColor={priceColor}
            hintIcon={<PriceIcon size={10} color={priceColor} />}
            warn={cost != null && line.unit_price < cost}
          />
        </div>
      </div>

      {/* Bottom action row — qty stepper, VAT picker, line total */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
        <QtyStepper value={line.qty} min={1} onChange={(qty) => onUpdate({ qty })} />
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <VatPicker
            value={line.vat_rate}
            onChange={(rate) => onUpdate({ vat_rate: rate })}
          />
          <span style={{ fontSize: 16, fontWeight: 600, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
            {fmtEUR(line.qty * line.unit_price)}
          </span>
        </div>
      </div>
    </div>
  );
}

/* ---------- Step 4 — Review + Save ---------- */

interface Step4Props {
  mode: WizardMode;
  customer: Customer;
  deliveryDate: string;
  issueDate: string;
  validUntil: string;
  terms: string;
  notes: string;
  lines: DraftLine[];
  variants: Variant[];
  plants: Plant[];
  supplierByVariant: Map<string, string>;
}

function Step4Review({
  mode, customer, deliveryDate, issueDate, validUntil, terms, notes, lines, variants, plants, supplierByVariant,
}: Step4Props) {
  const navigate = useNavigate();
  const save = useCreateDirectOrder();
  const quoteSaver = useQuoteSaver();
  // One id for the whole review session: a retry after Bloom's group-price
  // question (or a network blip) re-saves the SAME quote instead of a twin.
  const [quoteId] = useState(() => makeQuoteId());
  const [quoteSaving, setQuoteSaving] = useState<null | 'DRAFT' | 'SENT'>(null);
  const isQuote = mode === 'quote';
  // Bloom refuses to send a quote with a matched line priced at 0, and issues
  // no PDF while a line is unmatched (free-text) — so such quotes are saved
  // as drafts and finished in Bloom.
  const unpricedCount = lines.filter((l) => !l.draft && !(l.unit_price > 0)).length;
  const freeTextCount = lines.filter((l) => !!l.draft).length;

  async function onSaveQuote(status: 'DRAFT' | 'SENT') {
    setQuoteSaving(status);
    try {
      const res = await quoteSaver.save(buildNewQuotePayload({
        quoteId,
        customerId: customer.id,
        status,
        issueDate,
        validUntil,
        notes,
        terms,
        lines,
      }));
      if (!res) return;
      if (terms.trim()) saveLastTerms(terms.trim());
      toast.success(status === 'SENT' ? `Η προσφορά ${res.quoteNumber} είναι έτοιμη για αποστολή` : `Πρόχειρο ${res.quoteNumber} αποθηκεύτηκε`);
      navigate(`/quotes/${res.quoteId}`, { replace: true, state: status === 'SENT' ? { openSend: true } : undefined });
    } finally {
      setQuoteSaving(null);
    }
  }

  const subtotal = lines.reduce((s, l) => s + l.qty * l.unit_price, 0);
  const breakdown = vatBreakdown(
    lines.map((l) => ({ net: l.qty * l.unit_price, vat_rate: l.vat_rate })),
  );
  const vatTotal = breakdown.reduce((s, r) => s + r.amount, 0);
  const grandTotal = subtotal + vatTotal;

  function variantLabel(variantId: string): string {
    const v = variants.find((x) => x.id === variantId);
    if (!v) return variantId;
    const p = plants.find((x) => x.id === v.plant_id);
    return [p?.scientific_name, v.size_summary].filter(Boolean).join(' · ');
  }

  async function onSave() {
    try {
      const res = await save.mutateAsync({
        order: {
          customer_id: customer.id,
          status: 'PENDING',
          delivery_date: deliveryDate,
          notes: notes || null,
        },
        lines: lines.map((l, i) => draftLineToPayload(l, i)),
      });
      toast.success('Παραγγελία αποθηκεύτηκε');
      navigate(`/orders/${res.orderId}`, { replace: true });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Σφάλμα αποθήκευσης');
    }
  }

  return (
    <div className="px-4 mt-3 pb-32">
      {/* Hero grand total */}
      <div className="text-center my-6">
        <p className="text-eyebrow" style={{ marginBottom: 6 }}>Σύνολο με ΦΠΑ</p>
        <p className="font-display" style={{ fontSize: 48, lineHeight: 1, color: 'var(--sage-800)', fontWeight: 500 }}>
          {fmtEUR(grandTotal)}
        </p>
      </div>

      {/* Summary card */}
      <div className="bg-white rounded-xl p-4 space-y-2 shadow-card" style={{ boxShadow: 'var(--shadow-card)' }}>
        <Row label="Πελάτης" value={customer.trading_name || customer.legal_name} />
        {isQuote ? (
          <Row label="Ισχύει έως" value={fmtLongDate(validUntil)} />
        ) : (
          <Row label="Παράδοση" value={fmtLongDate(deliveryDate)} />
        )}
        <Row label="Γραμμές" value={String(lines.length)} />
      </div>

      {/* Totals breakdown card */}
      <div
        className="mt-3 bg-white rounded-xl p-4"
        style={{ boxShadow: 'var(--shadow-card)' }}
      >
        <div className="folio" style={{ marginBottom: 10 }}><span>Τιμολόγηση</span></div>

        <BreakdownRow label="Υποσύνολο" value={fmtEUR(subtotal)} />
        {breakdown.map((row) => (
          <BreakdownRow
            key={row.rate}
            label={VAT_LABEL[row.rate]}
            value={fmtEUR(row.amount)}
            sub={`επί ${fmtEUR(row.net)}`}
          />
        ))}
        <div className="hairline" style={{ margin: '10px 0 8px' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--sage-800)' }}>Σύνολο</span>
          <span className="font-mono-meta" style={{ fontSize: 18, fontWeight: 500, color: 'var(--sage-800)' }}>
            {fmtEUR(grandTotal)}
          </span>
        </div>
      </div>

      {/* Lines preview */}
      <div
        className="mt-3 bg-white rounded-xl overflow-hidden"
        style={{ boxShadow: 'var(--shadow-card)' }}
      >
        {lines.map((l, i) => {
          const v = variants.find((x) => x.id === l.variant_id);
          const p = plants.find((x) => x.id === v?.plant_id);
          const { primary, secondary } = pickPlantName(p ?? null);
          const supplier = supplierByVariant.get(l.variant_id);
          const size = l.draft ? (l.draft.size || null) : v ? sizeDetailsString({
            pot_volume_l: v.pot_volume_l,
            height_min_cm: v.height_min_cm,
            height_max_cm: v.height_max_cm,
            girth_min_cm: v.girth_min_cm,
            girth_max_cm: v.girth_max_cm,
          }) : null;
          return (
            <div key={l.variant_id}>
              {i > 0 && <div className="hairline" style={{ margin: '0 16px' }} />}
              <div style={{ padding: '12px 16px', display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ fontSize: 16, fontWeight: 600, lineHeight: 1.3, color: 'var(--ink-900)' }}>
                    {l.draft ? l.draft.name : primary === 'Φυτό' ? variantLabel(l.variant_id) : primary}
                  </p>
                  {secondary && (
                    <p
                      style={{ fontStyle: 'italic', fontSize: 13, lineHeight: 1.35, color: 'var(--ink-500)', marginTop: 1 }}
                    >
                      {secondary}
                    </p>
                  )}
                  {(supplier || size) && (
                    <p
                      style={{
                        fontSize: 13,
                        lineHeight: 1.4,
                        color: 'var(--ink-500)',
                        marginTop: 3,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {[supplier, size].filter(Boolean).join(' · ')}
                    </p>
                  )}
                  <p
                    style={{
                      fontSize: 13,
                      lineHeight: 1.4,
                      color: 'var(--ink-700)',
                      marginTop: 3,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <strong style={{ fontWeight: 600 }}>{l.qty}</strong> × {fmtEUR(l.unit_price)} · {VAT_LABEL[l.vat_rate]}
                  </p>
                </div>
                <span style={{ fontSize: 15, fontWeight: 600, marginTop: 1, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                  {fmtEUR(l.qty * l.unit_price)}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {notes && (
        <div
          className="mt-3 rounded-xl p-3"
          style={{ background: 'var(--cream-200)' }}
        >
          <div className="text-eyebrow" style={{ marginBottom: 4 }}>Σημειώσεις</div>
          <p style={{ fontSize: 13, color: 'var(--ink-700)', lineHeight: 1.5 }}>{notes}</p>
        </div>
      )}

      {isQuote && terms.trim() && (
        <div
          className="mt-3 rounded-xl p-3"
          style={{ background: 'var(--cream-200)' }}
        >
          <div className="text-eyebrow" style={{ marginBottom: 4 }}>Όροι</div>
          <p style={{ fontSize: 13, color: 'var(--ink-700)', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{terms}</p>
        </div>
      )}

      <div
        className="fixed bottom-0 inset-x-0 pb-safe"
        style={{ background: '#fff', borderTop: '1px solid rgba(63,75,70,0.10)', padding: '14px 20px 16px' }}
      >
        {isQuote ? (
          <>
            {unpricedCount > 0 && (
              <p style={{ fontSize: 12, color: 'var(--clay)', margin: '0 0 8px', textAlign: 'center' }}>
                {unpricedCount === 1 ? 'Μία γραμμή δεν έχει' : `${unpricedCount} γραμμές δεν έχουν`} τιμή.
                Αποθήκευσέ την ως πρόχειρο ή βάλε τιμή για αποστολή.
              </p>
            )}
            {freeTextCount > 0 && (
              <p style={{ fontSize: 12, color: 'var(--clay)', margin: '0 0 8px', textAlign: 'center' }}>
                {freeTextCount === 1 ? 'Μία γραμμή είναι' : `${freeTextCount} γραμμές είναι`} εκτός καταλόγου.
                Αποθήκευσέ την ως πρόχειρο και κάνε την αντιστοίχιση στο Bloom για να βγει PDF.
              </p>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                disabled={!!quoteSaving}
                onClick={() => void onSaveQuote('DRAFT')}
                className="btn-secondary ios-tap"
                style={{ flex: 1, height: 52 }}
              >
                {quoteSaving === 'DRAFT' ? 'Αποθήκευση…' : 'Πρόχειρο'}
              </button>
              <button
                type="button"
                disabled={!!quoteSaving || unpricedCount > 0 || freeTextCount > 0}
                onClick={() => void onSaveQuote('SENT')}
                className="btn-primary ios-tap"
                style={{ flex: 1.4 }}
              >
                <Send size={17} />
                {quoteSaving === 'SENT' ? 'Αποθήκευση…' : 'Αποστολή'}
              </button>
            </div>
          </>
        ) : (
          <button
            type="button"
            disabled={save.isPending}
            onClick={onSave}
            className="btn-primary ios-tap"
          >
            {save.isPending ? 'Αποθήκευση…' : 'Αποθήκευση παραγγελίας'}
          </button>
        )}
        {quoteSaver.sheet}
      </div>
    </div>
  );
}

function BreakdownRow({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
      <span style={{ fontSize: 13, color: 'var(--ink-500)' }}>
        {label}
        {sub && (
          <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--ink-300)' }}>{sub}</span>
        )}
      </span>
      <span className="font-mono-meta" style={{ fontSize: 13, color: 'var(--ink-700)' }}>
        {value}
      </span>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="text-sm text-ios-ink-sec">{label}</span>
      <span>{value}</span>
    </div>
  );
}
