import { Module } from "@nestjs/common";
import { ScopedAdminGuard } from "./guards/scoped-admin.guard";

@Module({
  providers: [ScopedAdminGuard],
  exports: [ScopedAdminGuard],
})
export class AuthModule {}
