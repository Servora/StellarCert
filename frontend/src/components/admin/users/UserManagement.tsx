import React, { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { userApi } from '../../../api/endpoints';
import { UserRole, type User as ApiUser } from '../../../api/types';
import { getErrorMessage } from '../../../api/types';
import { useUserListQuery } from '../../../api/queries';
import { useDebounce } from '../../../hooks/useDebounce';
import UserActivityModal from './UserActivityModal';

const USER_ROLES = [
  { value: UserRole.ADMIN, label: 'Admin' },
  { value: UserRole.ISSUER, label: 'Issuer' },
  { value: UserRole.RECIPIENT, label: 'Recipient' },
  { value: UserRole.VERIFIER, label: 'Verifier' },
  { value: UserRole.AUDITOR, label: 'Auditor' },
  { value: UserRole.USER, label: 'User' },
];

const ROLE_BADGES: Record<UserRole, string> = {
  [UserRole.ADMIN]: 'bg-purple-100 text-purple-800 dark:bg-purple-900/50 dark:text-purple-300',
  [UserRole.ISSUER]: 'bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-300',
  [UserRole.RECIPIENT]: 'bg-gray-100 text-gray-800 dark:bg-slate-700 dark:text-slate-200',
  [UserRole.VERIFIER]: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300',
  [UserRole.AUDITOR]: 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300',
  [UserRole.USER]: 'bg-slate-100 text-slate-800 dark:bg-slate-700 dark:text-slate-200',
};

interface User extends ApiUser {
  name?: string;
  isActive?: boolean;
  lastLogin?: string;
}

const UserManagement: React.FC = () => {
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(10);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [activityUser, setActivityUser] = useState<{ id: string; name: string } | null>(null);

  // Debounced so typing a name doesn't fire a request per keystroke. The list is
  // cached per (search, role, page, limit), so switching back to a previous
  // filter or page is instant instead of re-fetching.
  const debouncedSearch = useDebounce(search, 300);

  // Paged server-side, same page/limit pattern as CertificateTable (#1323).
  const usersQuery = useUserListQuery({
    page,
    limit,
    ...(debouncedSearch ? { search: debouncedSearch } : {}),
    ...(roleFilter !== 'all' ? { role: roleFilter } : {}),
  });

  const users: User[] = usersQuery.data?.users ?? [];
  const total = usersQuery.data?.total ?? 0;
  const totalPages = usersQuery.data?.totalPages ?? 0;
  const loading = usersQuery.isPending;
  const error = usersQuery.isError
    ? usersQuery.error instanceof Error
      ? usersQuery.error.message
      : 'Failed to fetch users'
    : actionError;

  const handleRoleChange = async (userId: string, newRole: string) => {
    setUpdatingId(userId);
    setActionError(null);
    try {
      await userApi.updateRole(userId, newRole);
      await usersQuery.refetch();
    } catch (err: unknown) { setActionError(getErrorMessage(err)); }
    finally { setUpdatingId(null); }
  };

  const handleToggleStatus = async (userId: string, current: boolean) => {
    setUpdatingId(userId);
    setActionError(null);
    try {
      await userApi.toggleStatus(userId, !current);
      await usersQuery.refetch();
    } catch (err: unknown) { setActionError(getErrorMessage(err)); }
    finally { setUpdatingId(null); }
  };

  const handleDelete = async (userId: string) => {
    if (!window.confirm('Delete this user?')) return;
    setActionError(null);
    try {
      await userApi.delete(userId);
      // Deleting the last row on a page would leave an empty page; step back.
      if (users.length === 1 && page > 1) setPage((p) => p - 1);
      else await usersQuery.refetch();
    } catch (err: unknown) { setActionError(getErrorMessage(err)); }
  };

  const displayName = (user: User) =>
    user.name || `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || user.email;

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-2xl font-bold text-gray-900 dark:text-white">User Management</h2>
        <span className="text-sm text-gray-500 dark:text-gray-400">{total} users</span>
      </div>
      <div className="flex flex-col sm:flex-row gap-4 mb-6">
        <input type="text" placeholder="Search by name or email…" value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          className="flex-1 rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-400" />
        <select value={roleFilter} onChange={(e) => { setRoleFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm text-gray-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
          <option value="all">All Roles</option>
          {USER_ROLES.map((role) => (
            <option key={role.value} value={role.value} className="bg-white text-gray-900 dark:bg-slate-800 dark:text-slate-100">
              {role.label}
            </option>
          ))}
        </select>
      </div>
      {error && <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">{error}</div>}
      {loading
        ? <div className="text-center py-12"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto" /></div>
        : (
          <div className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow dark:border-slate-700 dark:bg-slate-900">
            <table className="min-w-full divide-y divide-gray-200 dark:divide-slate-700">
              <thead className="bg-gray-50 dark:bg-slate-800">
                <tr>{['User','Role','Status','Last Login','Actions'].map((h) =>
                  <th key={h} className="px-6 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-slate-400">{h}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-slate-700">
                {users.map((user) => (
                  <tr key={user.id} className={updatingId === user.id ? 'opacity-50 pointer-events-none' : ''}>
                    <td className="px-6 py-4">
                      <div className="text-sm font-medium text-gray-900 dark:text-slate-100">
                        {displayName(user)}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-slate-400">{user.email}</div>
                    </td>
                    <td className="px-6 py-4">
                      <select value={user.role} onChange={(e) => handleRoleChange(user.id, e.target.value)}
                        className={`cursor-pointer rounded-full border-0 px-2 py-1 text-xs font-semibold ${ROLE_BADGES[user.role]}`}>
                        {USER_ROLES.map((role) => (
                          <option key={role.value} value={role.value} className="bg-white text-gray-900 dark:bg-slate-800 dark:text-slate-100">
                            {role.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-6 py-4">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={!!user.isActive}
                        aria-label={`${user.isActive ? 'Deactivate' : 'Activate'} ${displayName(user)}`}
                        onClick={() => handleToggleStatus(user.id, !!user.isActive)}
                        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${user.isActive ? 'bg-green-500' : 'bg-gray-300 dark:bg-slate-600'}`}>
                        <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transform transition-transform ${user.isActive ? 'translate-x-6' : 'translate-x-1'}`} />
                      </button>
                    </td>
                    <td className="px-6 py-4 text-sm text-gray-500 dark:text-slate-400">
                      {user.lastLogin ? new Date(user.lastLogin).toLocaleDateString() : 'Never'}
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-4">
                        <button type="button" onClick={() => setActivityUser({ id: user.id, name: displayName(user) })}
                          aria-label={`View activity for ${displayName(user)}`}
                          className="text-sm font-medium text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300">View Activity</button>
                        <button onClick={() => handleDelete(user.id)} className="text-sm font-medium text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300">Delete</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {users.length === 0 && <p className="py-8 text-center text-sm text-gray-500 dark:text-slate-400">No users found.</p>}

            {/* Pagination */}
            <div className="flex items-center justify-between border-t border-gray-200 px-6 py-4 dark:border-slate-700">
              <div className="flex items-center gap-2">
                <span className="text-sm text-gray-500 dark:text-slate-400">
                  {total === 0 ? '0 results' : `Showing ${(page - 1) * limit + 1} to ${Math.min(page * limit, total)} of ${total} results`}
                </span>
                <select
                  value={limit}
                  onChange={(e) => { setLimit(Number(e.target.value)); setPage(1); }}
                  aria-label="Users per page"
                  className="ml-2 rounded-md border border-gray-300 bg-white px-2 py-1 text-sm text-gray-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                >
                  <option value={10}>10</option>
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                  aria-label="Previous page"
                  className="rounded-md border border-gray-300 p-2 text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
                <span className="px-4 py-2 text-sm text-gray-700 dark:text-slate-300">
                  Page {page} of {Math.max(1, totalPages)}
                </span>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.min(Math.max(1, totalPages), p + 1))}
                  disabled={page >= totalPages}
                  aria-label="Next page"
                  className="rounded-md border border-gray-300 p-2 text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>
        )}
      {activityUser && (
        <UserActivityModal user={activityUser} onClose={() => setActivityUser(null)} />
      )}
    </div>
  );
};

export default UserManagement;
