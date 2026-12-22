import request from '@/utils/request';

/** @param {{ page?: number, size?: number, keyword?: string, status?: number|string, deptId?: number|null }} params */
export const pageUsers = (params) => request.get('/users', { params });

/** @param {{ username: string, password: string, nickname: string, email?: string, phone?: string, roleId: number, deptId: number, status: number, remark?: string }} data */
export const createUser = (data) => request.post('/users', data);

/** @param {number|string} id @param {{ nickname: string, email?: string, phone?: string, roleId: number, deptId?: number|null, status: number, remark?: string }} data */
export const updateUser = (id, data) => request.put(`/users/${id}`, data);

export const updateUserStatus = (id, status) => request.put(`/users/${id}/status`, { status });

export const resetUserPassword = (id, password) => request.put(`/users/${id}/password`, { password });

export const deleteUser = (id) => request.delete(`/users/${id}`);
