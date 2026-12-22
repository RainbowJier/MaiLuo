import request from '@/utils/request';

export const getDepartmentTree = (params) => request.get('/departments/tree', { params });

export const getDepartment = (id) => request.get(`/departments/${id}`);

export const createDepartment = (data) => request.post('/departments', data);

export const updateDepartment = (id, data) => request.put(`/departments/${id}`, data);

export const changeDepartmentStatus = (id, status) =>
  request.put(`/departments/${id}/status`, { status });

export const deleteDepartment = (id) => request.delete(`/departments/${id}`);

/** 部门选项（用于用户表单选择器，启用部门） */
export const getDepartmentOptions = (params) => request.get('/departments/options', { params });
