import Modal from '../../Modal';
import { useAuditSearchQuery } from '../../../api/queries';
import type { AuditLogItem } from '../../../api/types';

/** Most recent audit entries shown for a user. */
export const USER_ACTIVITY_LIMIT = 20;

interface Props {
  user: { id: string; name: string };
  onClose: () => void;
}

// Audit timestamps arrive either as epoch milliseconds or as ISO strings.
const formatTimestamp = (timestamp: string) => {
  const parsed = /^\d+$/.test(timestamp)
    ? new Date(Number(timestamp))
    : new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? timestamp : parsed.toLocaleString();
};

const formatAction = (action: string) =>
  action
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((word, i) => (i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(' ');

const describeEntry = (log: AuditLogItem) =>
  log.description ||
  log.errorMessage ||
  (log.resourceType
    ? `${log.resourceType}${log.resourceId ? ` ${log.resourceId}` : ''}`
    : '');

/**
 * Per-user activity history for the admin user list (#1322). Reads the user's
 * most recent entries from the audit log (GET /audit/logs?userId=…).
 */
export default function UserActivityModal({ user, onClose }: Props) {
  const activityQuery = useAuditSearchQuery({
    userId: user.id,
    take: USER_ACTIVITY_LIMIT,
  });
  const activities = activityQuery.data?.data ?? [];

  return (
    <Modal
      isOpen
      onClose={onClose}
      labelledBy="user-activity-title"
      wrapperClassName="fixed inset-0 z-50 flex items-center justify-center"
      overlayClassName="absolute inset-0 bg-black/50"
      dialogClassName="relative mx-4 w-full max-w-lg rounded-xl border border-gray-200 bg-white shadow-xl dark:border-slate-700 dark:bg-slate-900"
    >
      <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4 dark:border-slate-700">
        <h2 id="user-activity-title" className="text-lg font-semibold text-gray-800 dark:text-slate-100">
          Activity History — {user.name}
        </h2>
        <button
          type="button"
          onClick={onClose}
          className="text-xl font-bold text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
          aria-label="Close activity history"
        >
          &times;
        </button>
      </div>

      <div className="px-6 py-4 max-h-96 overflow-y-auto space-y-3">
        {activityQuery.isPending ? (
          <p className="py-8 text-center text-sm text-gray-500 dark:text-slate-400">Loading activity…</p>
        ) : activityQuery.isError ? (
          <p role="alert" className="py-8 text-center text-sm text-red-600 dark:text-red-400">
            {activityQuery.error instanceof Error
              ? activityQuery.error.message
              : 'Failed to load activity.'}
          </p>
        ) : activities.length === 0 ? (
          <p className="py-8 text-center text-sm text-gray-500 dark:text-slate-400">No activity found.</p>
        ) : (
          <ul className="space-y-3">
            {activities.map((activity) => (
              <li key={activity.id} className="flex gap-3 border-b border-gray-200 pb-3 text-sm last:border-b-0 dark:border-slate-700">
                <div className="flex-1">
                  <p className="font-medium text-gray-700 dark:text-slate-200">{formatAction(activity.action)}</p>
                  {describeEntry(activity) && (
                    <p className="mt-0.5 text-xs text-gray-500 dark:text-slate-400">{describeEntry(activity)}</p>
                  )}
                </div>
                <span className="whitespace-nowrap text-xs text-gray-400 dark:text-slate-500">
                  {formatTimestamp(activity.timestamp)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex justify-end border-t border-gray-200 px-6 py-4 dark:border-slate-700">
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg bg-gray-100 px-4 py-2 text-sm text-gray-700 hover:bg-gray-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          Close
        </button>
      </div>
    </Modal>
  );
}
