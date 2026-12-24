import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Cpu, DownloadCloud, Radio, Upload } from 'lucide-react'
import toast from 'react-hot-toast'
import { pickRelease, softwareApi, type Release, type Unit, type UpdateRow } from '@/api/software'
import { apiErrorMsg } from '@/api/client'
import {
  Badge, Button, Card, EmptyState, ErrorState, Modal, PageHeader, Select, Table, TableSkeleton, Textarea,
} from '@/components/ui'
import type { BadgeTone } from '@/components/ui'
import { cn } from '@/utils/cn'
import { formatDateTimeIST } from '@/utils/format'
import {
  STATE_WORDS, compareVersions, describeUnit, isRunning,
  type Manifest, type UnitKind, type UpdateState,
} from '@/utils/softwareUpdates'

const KEY = ['software-updates']
const KIND_WORDS: Record<UnitKind, { one: string; many: string }> = {
  drone: { one: 'Drone', many: 'Drones' },
  station: { one: 'Base station', many: 'Base stations' },
}
const RELEASE_TONE: Record<Release['status'], BadgeTone> = {
  draft: 'neutral', published: 'green', paused: 'orange', withdrawn: 'neutral',
}
const STATE_TONE: Record<UpdateState, BadgeTone> = {
  requested: 'amber', downloading: 'blue', installing: 'blue', succeeded: 'green',
  failed: 'red', rolled_back: 'red', cancelled: 'neutral',
}

/** Run a change, say how it went, and read the page again. */
function useChange<T>(fn: (arg: T) => Promise<void>, done: string, onDone?: () => void) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: () => { toast.success(done); onDone?.() },
    onError: (err) => toast.error(apiErrorMsg(err)),
    onSettled: () => qc.invalidateQueries({ queryKey: KEY }),
  })
}

function Switch({ on, label, disabled, onChange }: {
  on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void
}) {
  return (
    <button
      type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      onClick={() => onChange(!on)}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50',
        on ? 'bg-emerald-600' : 'bg-neutral-300',
      )}
    >
      <span className={cn('h-5 w-5 rounded-full bg-white shadow transition-transform', on ? 'translate-x-[22px]' : 'translate-x-0.5')} />
    </button>
  )
}

// ── Units ────────────────────────────────────────────────────────────────────

function UnitTable({ kind, units, releases, onUpdate }: {
  kind: UnitKind; units: Unit[]; releases: Release[]; onUpdate: (u: Unit) => void
}) {
  const words = KIND_WORDS[kind]
  const auto = useChange(
    ({ ids, on }: { ids: number[]; on: boolean }) => softwareApi.setAutoUpdate(kind, ids, on), 'Saved')
  const cancel = useChange(softwareApi.cancel, 'Update cancelled')
  const now = Date.now()
  const off = units.filter((u) => !u.auto_update)
  const all = off.length === 0

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-neutral-900 flex items-center gap-2">
          {kind === 'drone' ? <Cpu size={18} aria-hidden /> : <Radio size={18} aria-hidden />}
          {words.many} ({units.length})
        </h2>
        {units.length > 1 && (
          <Button size="sm" variant="secondary" loading={auto.isPending}
            onClick={() => {
              const change = all ? units : off
              if (confirm(`Turn auto-update ${all ? 'off' : 'on'} for ${change.length} ${words.many.toLowerCase()}?`)) {
                auto.mutate({ ids: change.map((u) => u.id), on: !all })
              }
            }}>
            Auto-update {all ? 'off' : 'on'} for all
          </Button>
        )}
      </div>
      {units.length === 0 ? (
        <Card><EmptyState icon={kind === 'drone' ? Cpu : Radio} title={`No ${words.many.toLowerCase()} yet`} /></Card>
      ) : (
        <Table>
          <Table.Root>
            <Table.Head>
              <tr>
                <Table.HeaderCell sticky>{words.one}</Table.HeaderCell>
                <Table.HeaderCell>Runs</Table.HeaderCell>
                <Table.HeaderCell>Auto-update</Table.HeaderCell>
                <Table.HeaderCell>State</Table.HeaderCell>
                <Table.HeaderCell>Last asked</Table.HeaderCell>
                <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
              </tr>
            </Table.Head>
            <Table.Body>
              {units.map((u) => {
                const line = describeUnit(u, now)
                const choices = choicesFor(u, releases)
                return (
                  <Table.Row key={u.id}>
                    <Table.Cell sticky className="font-medium whitespace-nowrap">{u.name}</Table.Cell>
                    <Table.Cell className="font-mono text-xs whitespace-nowrap">{u.running_version ?? '—'}</Table.Cell>
                    <Table.Cell>
                      <Switch on={u.auto_update} label={`Auto-update for ${u.name}`} disabled={auto.isPending}
                        onChange={(on) => auto.mutate({ ids: [u.id], on })} />
                    </Table.Cell>
                    <Table.Cell className="min-w-[220px]">
                      <Badge tone={line.tone} className="normal-case">{line.label}</Badge>
                      {line.detail && <p className="text-xs text-neutral-600 mt-1 max-w-xs">{line.detail}</p>}
                    </Table.Cell>
                    <Table.Cell className="text-xs text-neutral-600 whitespace-nowrap">
                      {u.checked_at ? formatDateTimeIST(u.checked_at) : '—'}
                    </Table.Cell>
                    <Table.Cell className="text-right whitespace-nowrap">
                      {u.active && u.active.state !== 'installing' ? (
                        <Button size="sm" variant="ghost" loading={cancel.isPending}
                          onClick={() => cancel.mutate(u.active!.update_id)}>Cancel</Button>
                      ) : !u.active && (
                        <Button size="sm" variant="secondary" disabled={choices.length === 0}
                          title={choices.length === 0 ? 'There is no other version for this unit' : undefined}
                          onClick={() => onUpdate(u)}>Update now</Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                )
              })}
            </Table.Body>
          </Table.Root>
        </Table>
      )}
    </section>
  )
}

/** The versions this unit could be sent, newest first. */
function choicesFor(u: Unit, releases: Release[]): Release[] {
  if (!u.running_version) return []
  return releases
    .filter((r) => r.kind === u.kind && r.board === u.board && r.status !== 'withdrawn' && r.version !== u.running_version)
    .sort((a, b) => compareVersions(b.version, a.version))
}

function UpdateNowModal({ unit, releases, onClose }: { unit: Unit; releases: Release[]; onClose: () => void }) {
  const choices = choicesFor(unit, releases)
  const [id, setId] = useState(choices[0]?.release_id)
  const send = useChange((releaseId: number) => softwareApi.updateNow(releaseId, unit), 'Update requested', onClose)
  const chosen = choices.find((r) => r.release_id === id)
  const older = chosen && compareVersions(chosen.version, unit.running_version!) < 0

  return (
    <Modal open onClose={onClose} title={`Update ${unit.name}`} description={`It runs ${unit.running_version} now.`}
      footer={<>
        <Button variant="ghost" onClick={onClose}>Close</Button>
        <Button icon={DownloadCloud} disabled={!chosen} loading={send.isPending} onClick={() => chosen && send.mutate(chosen.release_id)}>
          {older ? 'Go back to' : 'Install'} {chosen?.version}
        </Button>
      </>}>
      <div className="space-y-4">
        <Select label="Version" value={id} onChange={(e) => setId(Number(e.target.value))}>
          {choices.map((r) => (
            <option key={r.release_id} value={r.release_id}>
              {r.version}{r.status === 'published' ? '' : ` (${r.status})`}
              {compareVersions(r.version, unit.running_version!) < 0 ? ' — older' : ''}
            </option>
          ))}
        </Select>
        {chosen?.notes && <p className="text-sm text-neutral-700 whitespace-pre-line">{chosen.notes}</p>}
        {older && (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-2.5">
            This is an older version. Auto-update is switched off for this unit, or it would be updated again.
          </p>
        )}
        <p className="text-sm text-neutral-600">
          The unit asks for updates every 10 minutes. It installs only while it is free: not during a job, not within
          30 minutes before a booking, and not with the drone armed. If the new version does not work, it goes back by itself.
        </p>
      </div>
    </Modal>
  )
}

// ── Releases ─────────────────────────────────────────────────────────────────

const ROLLOUT_STEPS = [0, 10, 25, 50, 100]

function ReleaseTable({ releases, units }: { releases: Release[]; units: Unit[] }) {
  const change = useChange(
    ({ id, patch }: { id: number; patch: Parameters<typeof softwareApi.updateRelease>[1] }) =>
      softwareApi.updateRelease(id, patch), 'Saved')
  const [showOld, setShowOld] = useState(false)
  const shown = releases.filter((r) => showOld || r.status !== 'withdrawn')

  const publish = (r: Release) => {
    const n = units.filter((u) => u.kind === r.kind && u.auto_update).length
    const words = KIND_WORDS[r.kind]
    if (confirm(`Publish ${r.version}? ${n} ${(n === 1 ? words.one : words.many).toLowerCase()} with auto-update on `
      + `can install it (roll-out ${r.rollout_pct}%).`)) change.mutate({ id: r.release_id, patch: { status: 'published' } })
  }
  const withdraw = (r: Release) => {
    if (confirm(`Withdraw ${r.version}? Nobody can install it any more. Units that run it keep running it. This cannot be undone.`)) {
      change.mutate({ id: r.release_id, patch: { status: 'withdrawn' } })
    }
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-neutral-900">Releases</h2>
        {releases.some((r) => r.status === 'withdrawn') && (
          <Button size="sm" variant="ghost" onClick={() => setShowOld((v) => !v)}>
            {showOld ? 'Hide' : 'Show'} withdrawn
          </Button>
        )}
      </div>
      {shown.length === 0 ? (
        <Card>
          <EmptyState icon={DownloadCloud} title="No releases yet"
            description="Make a signed update with tools/release.py on the owner's computer, then upload it here." />
        </Card>
      ) : (
        <Table>
          <Table.Root>
            <Table.Head>
              <tr>
                <Table.HeaderCell sticky>Version</Table.HeaderCell>
                <Table.HeaderCell>For</Table.HeaderCell>
                <Table.HeaderCell>Status</Table.HeaderCell>
                <Table.HeaderCell>Roll-out</Table.HeaderCell>
                <Table.HeaderCell>What is new</Table.HeaderCell>
                <Table.HeaderCell>Uploaded</Table.HeaderCell>
                <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
              </tr>
            </Table.Head>
            <Table.Body>
              {shown.map((r) => (
                <Table.Row key={r.release_id}>
                  <Table.Cell sticky className="font-mono text-xs font-semibold whitespace-nowrap">{r.version}</Table.Cell>
                  <Table.Cell className="whitespace-nowrap">
                    {KIND_WORDS[r.kind].many} <span className="text-xs text-neutral-500">({r.board})</span>
                  </Table.Cell>
                  <Table.Cell><Badge tone={RELEASE_TONE[r.status]}>{r.status}</Badge></Table.Cell>
                  <Table.Cell>
                    {r.status === 'withdrawn' ? '—' : (
                      <Select aria-label={`Roll-out of ${r.version}`} className="min-w-[92px]" value={r.rollout_pct}
                        disabled={change.isPending}
                        onChange={(e) => change.mutate({ id: r.release_id, patch: { rollout_pct: Number(e.target.value) } })}>
                        {[...new Set([...ROLLOUT_STEPS, r.rollout_pct])].sort((a, b) => a - b)
                          .map((p) => <option key={p} value={p}>{p}%</option>)}
                      </Select>
                    )}
                  </Table.Cell>
                  <Table.Cell className="text-xs text-neutral-700 min-w-[180px] max-w-xs whitespace-pre-line">{r.notes || '—'}</Table.Cell>
                  <Table.Cell className="text-xs text-neutral-600 whitespace-nowrap">{formatDateTimeIST(r.created_at)}</Table.Cell>
                  <Table.Cell className="text-right whitespace-nowrap space-x-1">
                    {(r.status === 'draft' || r.status === 'paused') && (
                      <Button size="sm" disabled={change.isPending} onClick={() => publish(r)}>
                        {r.status === 'draft' ? 'Publish' : 'Resume'}
                      </Button>
                    )}
                    {r.status === 'published' && (
                      <Button size="sm" variant="secondary" disabled={change.isPending}
                        onClick={() => change.mutate({ id: r.release_id, patch: { status: 'paused' } })}>Pause</Button>
                    )}
                    {r.status !== 'withdrawn' && (
                      <Button size="sm" variant="ghost" disabled={change.isPending} onClick={() => withdraw(r)}>Withdraw</Button>
                    )}
                  </Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Root>
        </Table>
      )}
      <p className="text-xs text-neutral-600 max-w-3xl">
        A draft goes only to units you pick with "Update now": try it on one machine first. Once published, units with
        auto-update on install it by themselves. Roll-out is the share of those units that may have it. If a unit has to
        go back to its old version, the release is paused for everyone.
      </p>
    </section>
  )
}

function UploadModal({ onClose }: { onClose: () => void }) {
  const [picked, setPicked] = useState<{ manifest: Manifest; file: File } | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [notes, setNotes] = useState('')
  const upload = useChange(
    (p: { manifest: Manifest; file: File }) => softwareApi.upload(p.manifest, p.file, notes),
    'Uploaded as a draft', onClose)

  const pick = async (files: FileList | null) => {
    setPicked(null); setProblem(null)
    if (!files?.length) return
    setReading(true)
    try { setPicked(await pickRelease([...files])) } catch (err) { setProblem(apiErrorMsg(err)) } finally { setReading(false) }
  }

  return (
    <Modal open onClose={onClose} title="Upload a release"
      description="Pick both files that tools/release.py wrote: the update and its .json."
      footer={<>
        <Button variant="ghost" onClick={onClose}>Close</Button>
        <Button icon={Upload} disabled={!picked || reading} loading={upload.isPending} loadingText="Uploading…"
          onClick={() => picked && upload.mutate(picked)}>Upload as draft</Button>
      </>}>
      <div className="space-y-4">
        <input type="file" multiple accept=".json,.bin,.gz" aria-label="Update file and its .json"
          onChange={(e) => void pick(e.target.files)}
          className="block w-full text-sm text-neutral-700 file:mr-3 file:rounded-xl file:border-0 file:bg-neutral-100 file:px-4 file:py-2.5 file:text-sm file:font-medium file:text-neutral-900 hover:file:bg-neutral-200" />
        {problem && <p role="alert" className="text-sm text-rose-600">{problem}</p>}
        {picked && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm bg-neutral-50 rounded-xl p-4">
            <dt className="text-neutral-500">Version</dt><dd className="font-mono">{picked.manifest.version}</dd>
            <dt className="text-neutral-500">For</dt><dd>{KIND_WORDS[picked.manifest.kind].many} ({picked.manifest.board})</dd>
            <dt className="text-neutral-500">Size</dt><dd>{(picked.manifest.size / 1024).toFixed(0)} KB, checksum matches</dd>
          </dl>
        )}
        <Textarea label="What is new" value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)}
          placeholder="Shown to admins before they install it" />
      </div>
    </Modal>
  )
}

// ── History ──────────────────────────────────────────────────────────────────

function History({ rows, units }: { rows: UpdateRow[]; units: Unit[] }) {
  const name = (r: UpdateRow) => units.find((u) =>
    u.kind === (r.drone_id != null ? 'drone' : 'station') && u.id === (r.drone_id ?? r.station_id))?.name ?? '—'
  if (rows.length === 0) return null
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold text-neutral-900">Last 50 updates</h2>
      <Table>
        <Table.Root>
          <Table.Head>
            <tr>
              <Table.HeaderCell sticky>Unit</Table.HeaderCell>
              <Table.HeaderCell>From</Table.HeaderCell>
              <Table.HeaderCell>To</Table.HeaderCell>
              <Table.HeaderCell>Result</Table.HeaderCell>
              <Table.HeaderCell>Started by</Table.HeaderCell>
              <Table.HeaderCell>When</Table.HeaderCell>
            </tr>
          </Table.Head>
          <Table.Body>
            {rows.map((r) => (
              <Table.Row key={r.update_id}>
                <Table.Cell sticky className="font-medium whitespace-nowrap">{name(r)}</Table.Cell>
                <Table.Cell className="font-mono text-xs">{r.from_version ?? '—'}</Table.Cell>
                <Table.Cell className="font-mono text-xs">{r.version}</Table.Cell>
                <Table.Cell className="min-w-[200px]">
                  <Badge tone={STATE_TONE[r.state]}>{STATE_WORDS[r.state]}</Badge>
                  {r.note && !isRunning(r.state) && <p className="text-xs text-neutral-600 mt-1 max-w-sm">{r.note}</p>}
                </Table.Cell>
                <Table.Cell className="text-xs text-neutral-600 whitespace-nowrap">{r.requested_by ? 'An admin' : 'Auto-update'}</Table.Cell>
                <Table.Cell className="text-xs text-neutral-600 whitespace-nowrap">{formatDateTimeIST(r.updated_at)}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table.Root>
      </Table>
    </section>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function SoftwareUpdatesPage() {
  const [uploading, setUploading] = useState(false)
  const [updating, setUpdating] = useState<Unit | null>(null)
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: KEY,
    queryFn: softwareApi.overview,
    refetchInterval: (q) => (q.state.data?.units.some((u) => u.active) ? 10_000 : 60_000),
  })

  return (
    <div className="space-y-8">
      <PageHeader title="Software updates" className="mb-0"
        description="Which software the drones and base stations run, and which of them update themselves."
        actions={<Button icon={Upload} disabled={!data} onClick={() => setUploading(true)}>Upload release</Button>} />
      {isLoading ? <TableSkeleton /> : !data ? (
        <ErrorState title="Could not load the software updates" error={error} onRetry={() => void refetch()} />
      ) : (
        <>
          {(['drone', 'station'] as const).map((kind) => (
            <UnitTable key={kind} kind={kind} units={data.units.filter((u) => u.kind === kind)}
              releases={data.releases} onUpdate={setUpdating} />
          ))}
          <ReleaseTable releases={data.releases} units={data.units} />
          <History rows={data.history} units={data.units} />
          {updating && <UpdateNowModal unit={updating} releases={data.releases} onClose={() => setUpdating(null)} />}
          {uploading && <UploadModal onClose={() => setUploading(false)} />}
        </>
      )}
    </div>
  )
}
