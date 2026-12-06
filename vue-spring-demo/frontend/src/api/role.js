import request from '@/utils/request';

export const pageRoles = (params) => request.get('/roles', { params });

/** 全部角色（含已停用），用于下拉选择 */
export const listAllRoles = () => request.get('/roles/all');

export const createRole = (data) => request.post('/roles', data);

export const updateRole = (id, data) => request.put(`/roles/${id}`, data);

export const deleteRole = (id) => request.delete(`/roles/${id}`);
