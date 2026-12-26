import type { DetailWidgetProps, HttpTypes } from '@medusajs/framework/types'
import type { BoxtalFulfillment, BoxtalOrder, BoxtalPickupPoint, BoxtalState } from '../lib/types'
import { defineWidgetConfig } from '@medusajs/admin-sdk'
import { Button, Container, Heading, Input, Label, StatusBadge, Text, toast, usePrompt } from '@medusajs/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { sdk } from '../lib/sdk'

// The order's Boxtal panel: each Boxtal fulfilment with its state and the
// actions valid now, and "Ship this order" for an order that uses a Boxtal
// option and has no fulfilment yet. Every action goes through the plugin's
// admin routes (`/admin/boxtal/orders/...`), the same an agent calls.

const STATES: Record<BoxtalState, { label: string, color: 'green' | 'red' | 'blue' | 'orange' | 'grey' }> = {
  prepared: { label: 'Prepared, no label yet', color: 'grey' },
  submitting: { label: 'Buying the label…', color: 'blue' },
  booked: { label: 'Label bought', color: 'green' },
  unknown: { label: 'To check with Boxtal', color: 'orange' },
  rejected: { label: 'Refused by Boxtal', color: 'red' },
  cancelled: { label: 'Label cancelled', color: 'grey' },
}

const SET_ASIDE: Record<string, string> = {
  boxtal_order_mismatch: 'it names another Boxtal order than this fulfilment\'s',
  fulfillment_cancelled: 'the fulfilment or its label is cancelled',
  label_rejected: 'Boxtal refused this fulfilment\'s purchase',
  no_purchase: 'no label was bought for this fulfilment',
  boxtal_order_not_found: 'Boxtal does not know that order',
  boxtal_order_bound_elsewhere: 'that order belongs to another fulfilment',
  boxtal_order_of_another_shipment: 'that order ships another parcel',
  boxtal_order_cancelled_unproven: 'that order is cancelled and Boxtal has not confirmed which fulfilment it belongs to',
}

const REFRESH_ERRORS: Record<string, string> = {
  rate_limited: 'Boxtal asked to slow down',
  boxtal_error: 'Boxtal answered with a server error',
  timeout: 'Boxtal did not answer in time',
  unreachable: 'Boxtal could not be reached',
  malformed_answer: 'Boxtal\'s answer could not be read',
  unexpected_error: 'an unexpected error happened, retried by itself',
}

// Why the scheduled read-back stopped (`refresh.stopped.reason`).
const STOPPED: Record<string, string> = {
  label_not_ready: 'Boxtal has still not made the label ready, 30 days after it was bought: the automatic checks stopped.',
  tracking_stalled: 'The parcel\'s tracking has not moved for 30 days: the automatic checks stopped.',
  tracking_number_missing: 'Boxtal has still not given the tracking number Medusa\'s label needs, 30 days on: the automatic checks stopped. The PDF label still downloads.',
  read_failing: 'Boxtal could not be read for 30 days: the automatic checks stopped.',
}

// Why the Boxtal order this fulfilment held was taken from it (`demoted.reason`).
const DEMOTED: Record<string, string> = {
  bound_elsewhere: 'The Boxtal order entered for this fulfilment belongs to another one',
  tracking_names_another: 'Boxtal\'s tracking of the order entered for this fulfilment names another one',
  boxtal_order_cancelled: 'The Boxtal order entered for this fulfilment reads cancelled at Boxtal, and nothing at Boxtal tied it to this fulfilment',
}

/** A booking that rests on the shopkeeper's word only: read-only until Boxtal confirms it. */
const unconfirmed = (fulfillment: BoxtalFulfillment) => fulfillment.state === 'booked' && fulfillment.binding_proof === 'operator_unverified'

// The parcel's progress in words (`tracking.phase`), and the warnings.
const PHASES: Record<string, { label: string, color: 'green' | 'blue' | 'orange' | 'grey' }> = {
  announced: { label: 'Announced, not with the carrier yet', color: 'grey' },
  in_transit: { label: 'In transit', color: 'blue' },
  out_for_delivery: { label: 'Out for delivery', color: 'blue' },
  awaiting_collection: { label: 'Awaiting collection at the pickup point', color: 'orange' },
  delivered: { label: 'Delivered', color: 'green' },
}

const WARNINGS: Record<string, string> = {
  EXCEPTION: 'The carrier reports a problem with this parcel: check it in Boxtal, an action from you may be needed.',
  FAILED_ATTEMPT: 'The carrier could not deliver this parcel: a new attempt or a pickup may follow.',
  RETURNED: 'The parcel is on its way back to you: it will not be marked delivered by itself.',
}

const NATIVE_PENDING: Record<string, string> = {
  label: 'the label',
  shipment: 'the shipment',
  delivery: 'the delivery',
}

const REASONS: Record<string, string> = {
  timeout: 'Boxtal did not answer in time.',
  connection_lost: 'The connection to Boxtal broke.',
  server_error: 'Boxtal answered with a server error.',
  unexpected_status: 'Boxtal answered with a status it does not document as a refusal: the label may or may not have been bought.',
  malformed_answer: 'Boxtal\'s answer held no shipping order.',
  save_failed: 'Boxtal\'s answer could not be saved.',
  unexpected_error: 'An unexpected error happened after the request left.',
  refused: 'Boxtal refused the request: nothing was bought.',
  not_sent: 'The request could not be sent.',
}

function stateOf(fulfillment: BoxtalFulfillment) {
  if (fulfillment.state === 'submitting' && fulfillment.stale)
    return STATES.unknown
  if (unconfirmed(fulfillment))
    return { label: 'Entered by hand, not confirmed', color: 'orange' as const }
  // Once the carrier has it, the parcel's progress says more than the label's state.
  if (fulfillment.state === 'booked' && fulfillment.tracking && fulfillment.tracking.phase !== 'announced')
    return PHASES[fulfillment.tracking.phase] ?? STATES.booked
  return STATES[fulfillment.state]
}

const queryKey = (orderId: string) => ['boxtal-order', orderId]

function useBoxtalAction(orderId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ path, body }: { path: string, body?: Record<string, unknown> }) =>
      sdk.client.fetch<{ fulfillment: BoxtalFulfillment }>(`/admin/boxtal/orders/${orderId}${path}`, { method: 'POST', body: body ?? {} }),
    onSuccess: ({ fulfillment }, { path }) => {
      const state = stateOf(fulfillment)
      if (path.endsWith('/fetch') && fulfillment.state === 'booked') {
        if (fulfillment.documents?.label_ready)
          toast.success('The label is ready.')
        else
          toast.warning('Boxtal has no label for this shipment yet.')
        return
      }
      if ((fulfillment.state === 'booked' && !unconfirmed(fulfillment)) || fulfillment.state === 'cancelled' || fulfillment.canceled_at)
        toast.success(state.label)
      else
        toast.warning(state.label)
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKey(orderId) })
      // The order page's own sections (fulfilments, status).
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    },
  })
}

/** Downloads the label PDF through the admin route, with the dashboard's session, and saves it as a file. */
async function downloadLabel(orderId: string, fulfillmentId: string) {
  const response = await sdk.client.fetch<Response>(`/admin/boxtal/orders/${orderId}/fulfillments/${fulfillmentId}/label`, {
    headers: { accept: 'application/pdf' },
  })
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = `boxtal-label-${fulfillmentId}.pdf`
    document.body.appendChild(link)
    link.click()
    link.remove()
  }
  finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
}

function documentsLine(fulfillment: BoxtalFulfillment): string | null {
  if (fulfillment.state !== 'booked')
    return null
  if (fulfillment.documents?.label_ready)
    return `Ready${fulfillment.documents.label_format ? ` (${fulfillment.documents.label_format})` : ''}`
  const error = fulfillment.refresh?.last_error
  return `Waiting for Boxtal${error ? ` (last check: ${REFRESH_ERRORS[error] ?? error})` : ''}`
}

const DAYS: Record<string, string> = {
  monday: 'Mon',
  tuesday: 'Tue',
  wednesday: 'Wed',
  thursday: 'Thu',
  friday: 'Fri',
  saturday: 'Sat',
  sunday: 'Sun',
}

/** One line per day: "Mon 09:00–12:30, 14:00–19:00", "Sun closed". */
function openingLines(point: BoxtalPickupPoint): string[] {
  if (!point.opening_hours.some(day => day.periods.length))
    return []
  return point.opening_hours.map(day => `${DAYS[day.day] ?? day.day} ${day.periods.length ? day.periods.map(period => `${period.opens}–${period.closes}`).join(', ') : 'closed'}`)
}

/** The buyer's pickup point: where the label sends the parcel. */
function PickupPointBlock({ point }: { point: BoxtalPickupPoint }) {
  const hours = openingLines(point)
  return (
    <div className="flex flex-col gap-y-2 px-6 py-4" data-testid="boxtal-pickup-point">
      <Text size="small" weight="plus">Pickup point chosen by the buyer</Text>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1">
        <Text size="small" className="text-ui-fg-subtle">Point</Text>
        <Text size="small">{point.name}</Text>
        <Text size="small" className="text-ui-fg-subtle">Address</Text>
        <Text size="small">{[point.address.street, [point.address.postal_code, point.address.city].filter(Boolean).join(' '), point.address.country_code.toUpperCase()].join(', ')}</Text>
        <Text size="small" className="text-ui-fg-subtle">Carrier and offer</Text>
        <Text size="small" className="break-all" data-testid="boxtal-pickup-offer">{`${[point.carrier, point.service].filter(Boolean).join(', ') || point.offer_code} (${point.offer_code})`}</Text>
        <Text size="small" className="text-ui-fg-subtle">Code and network</Text>
        <Text size="small" className="break-all">{`${point.code} (${point.network})`}</Text>
        {hours.length > 0 && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Opening hours</Text>
            <div className="flex flex-col">
              {hours.map(line => <Text key={line} size="small">{line}</Text>)}
            </div>
          </>
        )}
        <Text size="small" className="text-ui-fg-subtle">Checked with Boxtal</Text>
        <Text size="small">{new Date(point.verified_at).toLocaleString()}</Text>
      </div>
    </div>
  )
}

function FulfillmentRow({ orderId, fulfillment, enabled }: { orderId: string, fulfillment: BoxtalFulfillment, enabled: boolean }) {
  const action = useBoxtalAction(orderId)
  const download = useMutation({
    mutationFn: () => downloadLabel(orderId, fulfillment.id),
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
  const labelLine = documentsLine(fulfillment)
  const prompt = usePrompt()
  const [boxtalOrderId, setBoxtalOrderId] = useState(fulfillment.boxtal_order_id_hint ?? (unconfirmed(fulfillment) ? fulfillment.boxtal_order_id : null) ?? '')
  const state = stateOf(fulfillment)
  const base = `/fulfillments/${fulfillment.id}`
  const attempt = fulfillment.last_attempt

  // A label still live at Boxtal on a fulfilment Medusa already cancelled.
  const liveLabelOnCancelled = fulfillment.state === 'booked' && !!fulfillment.canceled_at
  const cancel = async () => {
    const confirmed = await prompt(liveLabelOnCancelled
      ? {
          title: 'Cancel the label at Boxtal?',
          description: 'The fulfilment is already cancelled in Medusa, but its label is still live at Boxtal: it is cancelled there now.',
          confirmText: 'Cancel label',
          cancelText: 'Keep it',
        }
      : {
          title: 'Cancel this fulfilment?',
          description: fulfillment.state === 'booked'
            ? 'The label is cancelled at Boxtal first, then the fulfilment in Medusa.'
            : 'Nothing was bought at Boxtal: only the fulfilment is cancelled.',
          confirmText: 'Cancel fulfilment',
          cancelText: 'Keep it',
        })
    if (confirmed)
      action.mutate({ path: `${base}/cancel` })
  }

  const notCreated = async () => {
    const confirmed = await prompt({
      title: 'Boxtal has no order for this fulfilment?',
      description: 'Only if you checked in Boxtal that no shipping order exists for it: the label may then be bought again, and a wrong answer buys a second one.',
      confirmText: 'Boxtal has none',
      cancelText: 'Go back',
    })
    if (confirmed)
      action.mutate({ path: `${base}/resolve`, body: { not_created: true } })
  }

  return (
    <div className="flex flex-col gap-y-3 px-6 py-4" data-testid={`boxtal-fulfillment-${fulfillment.id}`}>
      <div className="flex items-center justify-between gap-x-4">
        <div className="flex flex-col">
          <Text size="small" weight="plus">{fulfillment.carrier ?? fulfillment.offer_code}</Text>
          <Text size="small" className="text-ui-fg-subtle">{fulfillment.service ?? fulfillment.offer_code}</Text>
        </div>
        <StatusBadge color={state.color}>{state.label}</StatusBadge>
      </div>

      <div className="grid grid-cols-2 gap-x-4 gap-y-1">
        <Text size="small" className="text-ui-fg-subtle">Fulfilment</Text>
        <Text size="small" className="break-all">{fulfillment.id}</Text>
        {fulfillment.delivery_option && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Delivery option</Text>
            <Text size="small" data-testid="boxtal-delivery-option">{fulfillment.delivery_option}</Text>
          </>
        )}
        {fulfillment.pickup_point && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Pickup point</Text>
            <Text size="small" className="break-all">{`${fulfillment.pickup_point.name} (${fulfillment.pickup_point.code})`}</Text>
          </>
        )}
        {fulfillment.boxtal_order_id && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Boxtal order</Text>
            <Text size="small" className="break-all">{`${fulfillment.boxtal_order_id} (${fulfillment.boxtal_status})${unconfirmed(fulfillment) ? ', not yet confirmed as this fulfilment\'s order' : ''}`}</Text>
          </>
        )}
        {labelLine && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Label</Text>
            <Text size="small" data-testid="boxtal-label-state">{labelLine}</Text>
          </>
        )}
        {fulfillment.tracking && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Parcel</Text>
            <Text size="small" data-testid="boxtal-parcel-status">
              {`${PHASES[fulfillment.tracking.phase]?.label ?? fulfillment.tracking.phase}${fulfillment.tracking.status_at ? ` (${fulfillment.tracking.status_at})` : ''}`}
            </Text>
          </>
        )}
        {fulfillment.tracking?.tracking_number && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Tracking number</Text>
            {fulfillment.tracking.tracking_url
              ? (
                  <a
                    href={fulfillment.tracking.tracking_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="txt-small break-all text-ui-fg-interactive hover:text-ui-fg-interactive-hover"
                    data-testid="boxtal-tracking-link"
                  >
                    {fulfillment.tracking.tracking_number}
                  </a>
                )
              : <Text size="small" className="break-all">{fulfillment.tracking.tracking_number}</Text>}
          </>
        )}
        {fulfillment.canceled_at && (
          <>
            <Text size="small" className="text-ui-fg-subtle">Fulfilment cancelled</Text>
            <Text size="small">{new Date(fulfillment.canceled_at).toLocaleString()}</Text>
          </>
        )}
      </div>

      {attempt?.reason && fulfillment.state !== 'booked' && (
        <Text size="small" className="text-ui-fg-subtle">
          {REASONS[attempt.reason] ?? attempt.reason}
          {attempt.errors.length ? ` (${attempt.errors.map(error => error.field ? `${error.code}: ${error.field}` : error.code).join(', ')})` : ''}
        </Text>
      )}
      {fulfillment.demoted && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-demoted">
          <Text size="small" weight="plus" className="text-ui-fg-error">
            {`${DEMOTED[fulfillment.demoted.reason] ?? fulfillment.demoted.reason}${fulfillment.demoted.by_fulfillment_id ? ` (${fulfillment.demoted.by_fulfillment_id})` : ''}: ${fulfillment.demoted.boxtal_order_id} was taken back from it.`}
          </Text>
          <Text size="small" className="text-ui-fg-subtle">{`Since ${new Date(fulfillment.demoted.at).toLocaleString()}. Nothing was cancelled at Boxtal.`}</Text>
        </div>
      )}
      {unconfirmed(fulfillment) && (
        <div className="rounded-md border border-ui-border-base bg-ui-bg-subtle px-3 py-2" role="status" data-testid="boxtal-binding-unconfirmed">
          <Text size="small" weight="plus">{`Not yet confirmed as this fulfilment's order: ${fulfillment.boxtal_order_id} was entered by hand, and Boxtal has not named this fulfilment with it yet.`}</Text>
          <Text size="small" className="text-ui-fg-subtle">
            {'Its status, tracking and label are shown, but it cannot be cancelled from here, and Medusa\'s label, shipment and delivery wait until Boxtal confirms it (the label\'s event, or a tracking naming this fulfilment). If the id is wrong, enter the right one or "Boxtal has no order"; to cancel it, use Boxtal\'s dashboard.'}
          </Text>
        </div>
      )}
      {fulfillment.attention === 'check_with_boxtal' && (
        <Text size="small">
          The label may or may not have been bought, and it is never sent again by itself. Look for this fulfilment's id in Boxtal's dashboard, then enter Boxtal's order id.
        </Text>
      )}
      {fulfillment.attention === 'binding_conflict' && fulfillment.binding_conflict && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-binding-conflict">
          <Text size="small" weight="plus" className="text-ui-fg-error">
            {`The Boxtal order ${fulfillment.binding_conflict.boxtal_order_id} is also claimed by ${fulfillment.binding_conflict.fulfillment_ids.join(', ')}.`}
          </Text>
          <Text size="small" className="text-ui-fg-subtle">Its cancellation is held: check in Boxtal which fulfilment this order ships.</Text>
        </div>
      )}
      {fulfillment.set_aside.length > 0 && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-set-aside">
          <Text size="small" weight="plus" className="text-ui-fg-error">Boxtal sent something that does not match this fulfilment</Text>
          {fulfillment.set_aside.map(entry => (
            <Text key={`${entry.at}-${entry.event_id ?? entry.boxtal_order_id}`} size="small" className="text-ui-fg-subtle">
              {`${new Date(entry.at).toLocaleString()}: ${entry.event_type ?? 'Boxtal order id'} for Boxtal order ${entry.boxtal_order_id}, set aside because ${SET_ASIDE[entry.reason] ?? entry.reason}. Nothing was changed: check it in Boxtal.`}
            </Text>
          ))}
        </div>
      )}
      {fulfillment.tracking?.warning && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-tracking-warning">
          <Text size="small" weight="plus" className="text-ui-fg-error">{WARNINGS[fulfillment.tracking.warning.status] ?? fulfillment.tracking.warning.status}</Text>
          {(fulfillment.tracking.warning.message || fulfillment.tracking.warning.at) && (
            <Text size="small" className="text-ui-fg-subtle">
              {[fulfillment.tracking.warning.at, fulfillment.tracking.warning.message].filter(Boolean).join(': ')}
            </Text>
          )}
        </div>
      )}
      {fulfillment.native.pending.length > 0 && fulfillment.native.last_error && (
        <Text size="small" className="text-ui-fg-subtle">
          {`Medusa's ${fulfillment.native.pending.map(work => NATIVE_PENDING[work] ?? work).join(', ')} could not be updated yet (${fulfillment.native.last_error}); it is retried by itself.`}
        </Text>
      )}
      {fulfillment.attention === 'label_on_cancelled_fulfillment' && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-label-on-cancelled">
          <Text size="small" weight="plus" className="text-ui-fg-error">
            {fulfillment.cancelled_during_purchase_at
              ? 'This fulfilment was cancelled in Medusa while its label was being bought: the label is live at Boxtal.'
              : 'This fulfilment is cancelled in Medusa, but its label is still live at Boxtal.'}
          </Text>
          {fulfillment.actions.includes('cancel') && <Text size="small" className="text-ui-fg-subtle">"Cancel label" cancels it at Boxtal.</Text>}
        </div>
      )}
      {fulfillment.attention === 'returned_after_delivery' && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-returned-after-delivery">
          <Text size="small" weight="plus" className="text-ui-fg-error">Marked delivered, but the carrier reports this parcel going back to you.</Text>
          <Text size="small" className="text-ui-fg-subtle">{'Medusa\'s delivery is not undone by itself: check the parcel in Boxtal and with the customer.'}</Text>
        </div>
      )}
      {fulfillment.attention === 'read_back_stopped' && fulfillment.refresh?.stopped && (
        <div className="rounded-md border border-ui-border-error bg-ui-bg-subtle px-3 py-2" role="alert" data-testid="boxtal-read-back-stopped">
          <Text size="small" weight="plus" className="text-ui-fg-error">{STOPPED[fulfillment.refresh.stopped.reason] ?? fulfillment.refresh.stopped.reason}</Text>
          <Text size="small" className="text-ui-fg-subtle">{`Since ${new Date(fulfillment.refresh.stopped.at).toLocaleString()}.${enabled ? ' Check it in Boxtal, then "Fetch again".' : ''}`}</Text>
        </div>
      )}

      {fulfillment.actions.includes('resolve') && (
        <div className="flex items-end gap-x-2">
          <div className="flex flex-1 flex-col gap-y-1">
            <Label size="small" htmlFor={`boxtal-order-id-${fulfillment.id}`}>Boxtal order id</Label>
            <Input
              id={`boxtal-order-id-${fulfillment.id}`}
              size="small"
              value={boxtalOrderId}
              onChange={event => setBoxtalOrderId(event.target.value)}
            />
          </div>
          <Button
            size="small"
            variant="secondary"
            disabled={!boxtalOrderId.trim() || action.isPending}
            onClick={() => action.mutate({ path: `${base}/resolve`, body: { boxtal_order_id: boxtalOrderId.trim() } })}
          >
            Check with Boxtal
          </Button>
        </div>
      )}

      {fulfillment.actions.length > 0 && (
        <div className="flex justify-end gap-x-2">
          {fulfillment.actions.includes('resolve') && (
            <Button size="small" variant="transparent" disabled={action.isPending} onClick={notCreated}>Boxtal has no order</Button>
          )}
          {fulfillment.actions.includes('cancel') && (
            <Button size="small" variant="secondary" disabled={action.isPending} onClick={cancel}>{liveLabelOnCancelled ? 'Cancel label' : 'Cancel'}</Button>
          )}
          {fulfillment.actions.includes('fetch') && (
            <Button size="small" variant="secondary" isLoading={action.isPending && action.variables?.path === `${base}/fetch`} disabled={action.isPending} onClick={() => action.mutate({ path: `${base}/fetch` })}>Fetch again</Button>
          )}
          {fulfillment.actions.includes('download_label') && (
            <Button size="small" isLoading={download.isPending} onClick={() => download.mutate()}>Download label</Button>
          )}
          {fulfillment.actions.includes('purchase') && (
            <Button size="small" isLoading={action.isPending} onClick={() => action.mutate({ path: `${base}/purchase` })}>Buy label</Button>
          )}
        </div>
      )}
    </div>
  )
}

const BoxtalOrderWidget = ({ data: order }: DetailWidgetProps<HttpTypes.AdminOrder>) => {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: queryKey(order.id),
    queryFn: () => sdk.client.fetch<{ order: BoxtalOrder }>(`/admin/boxtal/orders/${order.id}`),
  })
  const ship = useBoxtalAction(order.id)

  const boxtal = data?.order
  if (!isLoading && !isError && boxtal && !boxtal.uses_boxtal && !boxtal.fulfillments.length)
    return null

  return (
    <Container className="divide-y p-0" data-testid="boxtal-order-widget">
      <div className="flex items-center justify-between px-6 py-4">
        <Heading level="h2">Boxtal shipping</Heading>
        {boxtal?.boxtal_enabled && boxtal.can_ship && (
          <Button size="small" isLoading={ship.isPending} onClick={() => ship.mutate({ path: '/ship' })}>Ship this order</Button>
        )}
      </div>
      {isLoading && <Text size="small" className="px-6 py-4 text-ui-fg-subtle">Loading…</Text>}
      {boxtal?.pickup_point && <PickupPointBlock point={boxtal.pickup_point} />}
      {isError && <Text size="small" className="px-6 py-4 text-ui-fg-error">{(error as Error).message}</Text>}
      {boxtal && !boxtal.boxtal_enabled && (
        <Text size="small" className="px-6 py-4 text-ui-fg-subtle" data-testid="boxtal-switched-off">
          Boxtal is switched off for this shop: its labels are shown as they were, and nothing can be bought, cancelled, fetched or downloaded until it is switched on again.
        </Text>
      )}
      {boxtal?.boxtal_enabled && !boxtal.fulfillments.length && (
        <Text size="small" className="px-6 py-4 text-ui-fg-subtle">
          {boxtal.can_ship
            ? 'Not shipped yet. "Ship this order" prepares the fulfilment and buys the Boxtal label.'
            : boxtal.ship_unavailable_reason}
        </Text>
      )}
      {boxtal?.fulfillments.map(fulfillment => (
        <FulfillmentRow key={fulfillment.id} orderId={order.id} fulfillment={fulfillment} enabled={boxtal.boxtal_enabled} />
      ))}
    </Container>
  )
}

export const config = defineWidgetConfig({
  zone: 'order.details',
  id: 'medusa-plugin-boxtal:order-shipping',
})

export default BoxtalOrderWidget
