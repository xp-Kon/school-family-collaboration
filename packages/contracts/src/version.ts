import { z } from 'zod';

/** 版本号存 32 位整数，上限取 INT_MAX-1，加一不会溢出 */
export const version = z.number().int().min(1).max(2147483646);