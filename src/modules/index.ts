// Every feature of the backend. Add new modules here (see src/module.ts).
import type { Module } from '../module';
import { analyticsModule } from './analytics';
import { contentModule } from './content';
import { legalModule } from './legal';

export const modules: Module[] = [contentModule(), analyticsModule(), legalModule()];
