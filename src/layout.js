'use strict'
const { version } = require('../package.json')
const template = `<div class="panel plugin-heading">
  <h3>Gist 同步</h3>
  <span class="version-check"><small>插件版本 v${version}</small>
    <button class="btn btn-link btn-sm" [disabled]="s.updateBusy || s.restartVersion" (click)="s.updatePlugin(proxy)">检查更新</button>
  </span>
  <button class="btn btn-primary btn-sm" *ngIf="s.availableUpdate" [disabled]="s.updateBusy" (click)="s.updatePlugin(proxy, true)">安装更新 v{{s.availableUpdate.version}}</button>
  <small role="status" *ngIf="s.updateMessage">{{s.updateMessage}}</small>
  <small role="alert" class="text-danger" *ngIf="s.updateError">{{s.updateError}}</small>
</div>
<section class="panel" *ngIf="!state; else connected">
  <h4>绑定已有 Gist</h4>
  <p>手动创建 Secret Gist，文件名填 <code>tabby-vault.json</code>，内容填 <code>&#123;&#125;</code>。其他设备绑定相同的 ID。</p>
  <label>Gist ID<input class="form-control" [(ngModel)]="id" autocomplete="off"></label>
  <label>同步代理（本机可选）<input class="form-control" [(ngModel)]="proxy" placeholder="留空跟随系统，例如 http://127.0.0.1:10808"></label>
  <label>GitHub 令牌<input class="form-control" type="password" [(ngModel)]="token" autocomplete="off" placeholder="Gists 读写权限"></label>
  <label>加密密码<input class="form-control" [type]="showPasswords ? 'text' : 'password'" [(ngModel)]="password" autocomplete="off" spellcheck="false" placeholder="至少 12 位，各设备使用相同密码"></label>
  <label>确认加密密码<input class="form-control" [type]="showPasswords ? 'text' : 'password'" [(ngModel)]="confirmPassword" autocomplete="off" spellcheck="false" placeholder="再次输入加密密码"></label>
  <label><input type="checkbox" [(ngModel)]="showPasswords"> 显示加密密码</label>
  <p class="text-danger" role="status" *ngIf="confirmPassword && confirmPassword !== password">两次输入的加密密码不一致。</p>
  <label>设备显示名<input class="form-control" [(ngModel)]="name" maxlength="64" placeholder="留空则生成，例如 Windows-a1b2c3"></label>
  <p>持有 Gist 链接的人可看到显示名和上传时间。</p>
  <button class="btn btn-primary" [disabled]="s.busy || !id.trim() || !token.trim() || password.length < 12 || password !== confirmPassword" (click)="connect()">验证并绑定</button>
</section>
<ng-template #connected>
  <section class="panel rowline">
    <div><h4>自动同步</h4><p>后台正常合并两端修改，冲突时暂停。</p></div>
    <button class="switch" role="switch" aria-label="自动同步" [attr.aria-checked]="state.enabled" [disabled]="s.busy" (click)="setAutoSync(!state.enabled)"><span></span></button>
  </section>
  <section class="panel rowline">
    <div><h4>加密同步 SSH 登录密码</h4>
      <p>每台设备单独开启。按主机、端口和用户名匹配，只同步 Tabby 已保存的登录密码，不含私钥和私钥口令。</p>
      <p *ngIf="state.syncSSH">下次同步时生效。关闭开关不会删除已上传的密码。恢复配置历史不会回滚密码。</p>
    </div>
    <button class="switch" role="switch" aria-label="加密同步 SSH 登录密码" [attr.aria-checked]="!!state.syncSSH" [disabled]="s.busy" (click)="setSSH(!state.syncSSH)"><span></span></button>
  </section>
  <section class="panel">
    <label for="gist-strategy">同步策略（点击「立即同步」时执行）</label>
    <p>{{strategy === 'push' ? '仅本次以本机为准，覆盖云端差异。' : strategy === 'pull' ? '仅本次以云端为准，覆盖本机差异。' : '合并两端独立修改，遇到冲突时暂停并等待检查。'}}</p>
    <div class="setting-controls">
      <select id="gist-strategy" class="form-control" [(ngModel)]="strategy" [disabled]="s.busy">
        <option value="merge">正常合并（推荐）</option><option value="push">强制上传</option><option value="pull">强制下载</option>
      </select>
      <button class="btn btn-primary" [disabled]="s.busy || !m.observed" (click)="act('sync')">立即同步</button>
      <button class="btn btn-secondary" [disabled]="s.busy" (click)="inspect()">检查差异</button>
    </div>
  </section>
  <div class="versions">
    <section class="panel"><small>本地版本</small><strong>{{ state.synced ? 'v' + state.synced.version : '尚未同步' }}</strong>
      <small>{{ state.base && s.configHash !== state.base.local ? '本机有待同步修改' : (state.synced?.time | date:'yyyy/MM/dd HH:mm:ss') }}</small></section>
    <section class="panel"><small>远端版本</small><strong>{{ m.remoteVersion ? 'v' + m.remoteVersion.version : m.observed ? '待初始化' : '待检查' }}</strong>
      <small>{{ m.remoteVersion?.time | date:'yyyy/MM/dd HH:mm:ss' }} {{ m.remoteVersion?.deviceName }}</small></section>
  </div>
  <ng-template #diffPanel>
    <section class="panel" *ngIf="comparison as diff">
      <div class="rowline"><h4>本机与云端 v{{diff.version}} 的差异（{{diff.rows.length}}）</h4>
        <button class="btn btn-link" (click)="comparison = null; detail = null">关闭比较</button></div>
      <p *ngIf="s.configHash !== diff.localHash">本机配置已变化，此处显示比较时的内容。</p>
      <p *ngIf="!diff.rows.length">两份同步配置一致。</p>
      <p *ngIf="diff.rows.length">行号对应两侧格式化后的 JSON。点击参数查看差异和前后各两行。</p>
      <article *ngFor="let row of diff.rows | slice:0:diff.limit">
        <button class="btn btn-link diff-field" [attr.aria-expanded]="detail?.row === row" (click)="toggleDifference(row)">
          <code>{{row.path}}</code> · {{row.kind}}</button>
        <small class="block">本机 {{row.localLine ? 'L' + row.localLine : '（不存在）'}} · 云端 {{row.cloudLine ? 'L' + row.cloudLine : '（不存在）'}}</small>
        <div class="versions" *ngIf="detail?.row === row">
          <div><small>本机</small><pre>{{detail.local}}</pre></div><div><small>云端 v{{diff.version}}</small><pre>{{detail.cloud}}</pre></div>
        </div>
      </article>
      <button class="btn btn-link" *ngIf="diff.rows.length > diff.limit" (click)="diff.limit = diff.limit + 20">显示更多差异</button>
    </section>
  </ng-template>
  <ng-container *ngIf="comparison && !comparison.historical"><ng-container *ngTemplateOutlet="diffPanel"></ng-container></ng-container>
  <section class="panel" *ngIf="m.conflicts.length || editor">
    <h4>冲突检查</h4><p>可逐项处理，或在上方选择强制上传或下载，再点击「立即同步」。</p>
    <div class="actions">
    <button class="btn btn-primary" [disabled]="s.busy || !m.conflicts.length" (click)="review()">逐项检查（{{m.conflicts.length}}）</button></div>
    <div *ngIf="editor"><article *ngFor="let r of editor.rows">
      <h5>{{ r.path }}</h5><details><summary>共同版本</summary><pre>{{r.original}}</pre></details>
      <div class="versions"><div><small>本机</small><pre>{{r.local}}</pre></div><div><small>云端</small><pre>{{r.cloud}}</pre></div></div>
      <select class="form-control" [(ngModel)]="r.side" aria-label="冲突处理"><option value="">请选择</option><option value="local">保留本机值</option><option value="cloud">保留云端值</option><option value="custom">编辑 JSON 值</option></select>
      <textarea *ngIf="r.side === 'custom'" class="form-control" [(ngModel)]="r.text" rows="4" aria-label="自定义 JSON"></textarea>
    </article><div class="actions"><button class="btn btn-primary" [disabled]="s.busy" (click)="resolve()">应用处理结果并合并</button>
    <button class="btn btn-secondary" (click)="editor = null">取消编辑</button></div></div>
  </section>
  <section class="panel"><h4>本机同步历史</h4><p *ngIf="!state.events?.length">尚无本机同步记录</p>
    <div class="scroll"><div class="event" *ngFor="let e of state.events | slice:0:(allEvents ? 100 : 5)"><i></i><div>{{e.operation}} <small>v{{e.version}}</small><small class="block">{{e.time | date:'yyyy/MM/dd HH:mm:ss'}} · {{e.deviceName}}</small></div></div></div>
    <button class="btn btn-link" *ngIf="state.events?.length > 5" [attr.aria-expanded]="!!allEvents" (click)="allEvents = !allEvents">{{allEvents ? '只看最近 5 条' : '展开全部（' + state.events.length + ' 条）'}}</button>
  </section>
  <section class="panel"><h4>云端历史版本</h4><label>保留数量（当前版本另计，0–100）</label>
    <div class="actions"><input class="form-control count" type="number" aria-label="历史版本保留数量" min="0" max="100" [ngModel]="newCount ?? m.keep" (ngModelChange)="newCount = $event">
    <button class="btn btn-secondary" [disabled]="s.busy || newCount == null || newCount === m.keep || !m.observed" (click)="act('keep')">保存数量</button></div>
    <div class="scroll"><div class="rowline history" *ngFor="let v of m.history | slice:1">
    <span>v{{v.version}} · {{v.operation}} <small>{{v.time | date:'yyyy/MM/dd HH:mm:ss'}} · {{v.deviceName}}</small></span>
    <div><button class="btn btn-link" [attr.aria-expanded]="preview?.entry.id === v.id" (click)="viewVersion(v.id)">{{preview?.entry.id === v.id ? '收起' : '查看'}}</button>
    <button class="btn btn-link" [disabled]="s.busy" (click)="act('restore', v.id)">恢复</button></div></div></div>
    <div *ngIf="preview"><h5>v{{preview.entry.version}} 配置快照</h5><pre>{{preview.text}}</pre>
      <button class="btn btn-link" (click)="compare(preview.entry, true)">与本机比较</button>
      <button class="btn btn-link" (click)="viewVersion(preview.entry.id)">关闭快照</button>
      <ng-container *ngIf="comparison?.historical"><ng-container *ngTemplateOutlet="diffPanel"></ng-container></ng-container>
    </div>
  </section>
  <section class="panel">
    <div class="rowline"><h4>同步加密密码</h4>
      <button *ngIf="!passwordEdit" class="btn btn-secondary" [disabled]="s.busy" (click)="editPassword()">修改加密密码</button>
    </div>
    <div *ngIf="passwordEdit as form">
      <p>当前存档和插件内历史将用新密码重新加密。GitHub 旧提交仍可用原密码解密。</p>
      <p>其他设备也在这里输入本机原密码和相同的新密码，即可更新本机凭据。</p>
      <label>原加密密码<input class="form-control" type="password" [(ngModel)]="form.original" autocomplete="off" [disabled]="s.busy"></label>
      <label>新加密密码<input class="form-control" type="password" [(ngModel)]="form.next" autocomplete="new-password" placeholder="至少 12 位" [disabled]="s.busy"></label>
      <label>确认新加密密码<input class="form-control" type="password" [(ngModel)]="form.confirmation" autocomplete="new-password" placeholder="再次输入新密码" [disabled]="s.busy"></label>
      <p class="text-danger" role="status" *ngIf="form.next && form.next === form.original">新加密密码不能与原密码相同。</p>
      <p class="text-danger" role="status" *ngIf="form.confirmation && form.next !== form.confirmation">两次输入的新加密密码不一致。</p>
      <div class="actions">
        <button class="btn btn-primary" [disabled]="s.busy || !form.original || form.next.length < 12 || form.next === form.original || form.next !== form.confirmation" (click)="changePassword()">确认修改</button>
        <button class="btn btn-secondary" [disabled]="s.busy" (click)="passwordEdit = null">取消</button>
      </div>
    </div>
  </section>
  <section class="panel"><label for="gist-device-name">本机显示名</label>
    <div class="setting-controls">
      <input id="gist-device-name" class="form-control" [(ngModel)]="name" maxlength="64">
      <button class="btn btn-secondary" [disabled]="s.busy || !name.trim() || name.trim() === state.source?.name" (click)="rename()">保存名称</button>
    </div>
    <p>下次写入 Gist 时使用此名称。持有链接的人可见。</p>
  </section>
  <section class="panel"><label for="gist-proxy">同步代理（仅本机）</label>
    <div class="setting-controls">
      <input id="gist-proxy" class="form-control" [(ngModel)]="proxy" placeholder="留空跟随系统，例如 http://127.0.0.1:10808">
      <button class="btn btn-secondary" [disabled]="s.busy" (click)="saveProxy()">保存并检查</button>
    </div>
  </section>
  <section class="panel rowline"><div><small>已绑定 Gist</small><code class="block">{{state.id}}</code></div><button class="btn btn-secondary" [disabled]="s.busy" (click)="disconnect()">断开连接</button></section>
</ng-template>
<p aria-live="polite">{{s.busy ? '处理中…' : m.message}}</p><p *ngIf="s.error" class="text-danger">{{s.error}}</p>`
const styles = `:host {
  display:block; width:100%; max-width:880px; background:transparent;
  --line:rgba(193,211,226,.30); --secondary:#e0e8ee; --text:#f4f7fa;
  color:var(--text); text-shadow:0 1px 3px rgba(12,18,24,.9);
}
h3 { margin:0; }
.plugin-heading { display:flex; align-items:center; flex-wrap:wrap; gap:4px 8px; overflow-wrap:anywhere; }
.version-check { display:inline-flex; align-items:center; gap:6px; white-space:nowrap; }
.version-check button { padding:2px 4px; font-size:12px; }
h4,label { font-size:14px; font-weight:600; margin:0; } h5 { font-size:14px; }
.panel { border:1px solid var(--line); border-radius:8px; padding:16px; margin:0 0 12px; background:rgba(32,44,56,.20); }
p,small { font-size:12px; color:var(--secondary); } p { margin:4px 0 0; } label,.block,strong { display:block; }
.form-control { margin:7px 0; color:var(--text); background-color:rgba(34,48,61,.64); border:1px solid var(--line); }
.form-control:disabled { color:var(--secondary); background-color:rgba(34,48,61,.48); }
.form-control::placeholder { color:var(--secondary); opacity:.85; }
select option { color:var(--text); background-color:#30404e; }
.btn-secondary { color:var(--text); background-color:rgba(34,48,61,.64); border-color:var(--line); }
.btn-secondary:hover:enabled { background-color:rgba(42,76,97,.85); }
.btn-link, code { color:#c3ebff; text-shadow:inherit; }
:focus-visible { outline:2px solid #8dd7f7; outline-offset:2px; }
.panel + p { margin:10px 0; } .rowline,.actions,.event { display:flex; align-items:center; gap:10px; }
.rowline { justify-content:space-between; } .actions { margin-top:10px; flex-wrap:wrap; }
.setting-controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:7px; }
.setting-controls .form-control { width:20rem; max-width:100%; min-width:0; box-sizing:border-box; margin:0; }
#gist-strategy { width:13rem; } #gist-device-name { width:16rem; }
.switch { flex:none; width:37px; height:21px; border:0; border-radius:12px; padding:3px; background:#718098; }
.switch span { display:block; border-radius:50%; width:15px; height:15px; background:#151a22; transition:transform .15s; }
.switch[aria-checked=true] { background:#32b8f5; } .switch[aria-checked=true] span { transform:translateX(16px); }
.versions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; } strong { font-size:18px; margin:6px 0 2px; }
.scroll { max-height:205px; overflow:auto; } .event,.history,article { border-top:1px solid var(--line); margin-top:8px; padding-top:8px; }
.event i { border-radius:50%; background:#26bf75; width:8px; height:8px; flex:none; }
.count { width:6ch; min-width:4rem; margin:0; text-align:center; appearance:textfield; }
.count::-webkit-inner-spin-button, .count::-webkit-outer-spin-button { -webkit-appearance:none; margin:0; }
pre { color:var(--text); background:rgba(34,48,61,.64); border:1px solid var(--line); border-radius:6px; padding:8px;
  font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; max-height:200px; overflow:auto; } code { overflow-wrap:anywhere; }
.diff-field { white-space:normal; text-align:left; padding:0; }
@media(max-width:520px){ .versions { grid-template-columns:1fr; } .rowline { flex-wrap:wrap; } }`
module.exports = { template, styles }
