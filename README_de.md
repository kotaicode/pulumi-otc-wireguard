# WireGuard-VPN auf OTC (Pulumi)

> **Hinweis:** Englische Fassung: [README.md](README.md)

Dieser Stack setzt einen WireGuard-Server auf OTC-ECS auf und verwaltet Peers über die Pulumi-Konfiguration.

## Was der Stack macht

- Nutzt ein **bestehendes** OTC-VPC/Subnetz (per Subnetz-UUID), legt **Sicherheitsgruppen** an (siehe [Sicherheitsgruppen](#sicherheitsgruppen)), ECS und EIP.
- Richtet **WireGuard** auf der ECS ein; optional `**serviceSubnetId`**, um nur ein gewähltes Subnetz-CIDR durch den Tunnel zu routen.
- Speichert die Peer-Konfiguration in **OBS** (`wireguard/peers.conf`); die ECS synchronisiert Peers per Timer.
- **IAM:** legt die OBS-Rolle **`wireguard_obs_sync`** (Bucket-Zugriff); die **Agency** delegierst du in OTC an **ECS** — die Rolle/Policy hängst du an die **Benutzergruppe** (**Konsole** oder optional Pulumi, siehe [IAM-Agency](#iam-agency-und-obs-bucket)).

## Voraussetzungen

- Pulumi-CLI für deinen Stack konfiguriert (z. B. `dev`).
- OTC-Zugangsdaten für den Provider.
- Node.js und npm installiert.
- Optional für lokale Schlüsselerzeugung: `wg`-CLI.

## Inhalt

- [Deploy und Rollout](#deploy-und-rollout)
- [Sicherheitsgruppen](#sicherheitsgruppen)
- [IAM-Agency und OBS-Bucket](#iam-agency-und-obs-bucket)
- [Server-Public-Key und Client-Config](#server-public-key-und-client-config)
- [Peers und Skripte](#peers-hinzufügen)
- [Netzwerk und Konfiguration](#netzwerk-und-konfiguration)

## Deploy und Rollout

1. Abhängigkeiten installieren:

```bash
npm install
```

1. Erforderliche Stack-Konfiguration setzen (Beispiel `dev`):

```bash
pulumi config set pulumi-otc-wireguard:region eu-de --stack dev
pulumi config set pulumi-otc-wireguard:existingSubnetId "<subnetz-uuid-aus-otc-konsole>" --stack dev
```

Für **privates OBS** (Peer-Sync) nur den **Agency-Namen** setzen — derselbe Name wie später in der OTC-Agency (siehe [IAM-Agency und OBS-Bucket](#iam-agency-und-obs-bucket)):

```bash
pulumi config set pulumi-otc-wireguard:wireguardAgencyName ecs_wireguard_obs_reader --stack dev
```

1. Deploy:

```bash
pulumi up --stack dev
```

1. Outputs auslesen:

- `wireguardEndpoint` (Server-Endpunkt)
- `wireguardClientSubnet` (Client-Subnetz / Tunnel)
- `wireguardServerAddress` (Server-Tunnel-IP)
- `routedVpcSubnet` / `vpcCidr` (Client-`AllowedIPs` vs. gesamtes VPC; siehe `serviceSubnetId` unten)
- `wireguardClientConfigTemplate` (Client-Gerüst mit Endpoint + AllowedIPs)
- `wireguardServerPublicKeyUrl` (HTTPS-URL des Server-Public-Keys in OBS nach Bootstrap)
- `wireguardServerPublicKeyHowTo` (Kurzreferenz curl / gen-client-config)
- `wireguardAgencyManualPolicyDocument` — **JSON-Policy** für die Benutzergruppe der Agency (nach `pulumi up` kopieren, siehe [IAM-Agency](#iam-agency-und-obs-bucket))
- `wireguardVpnTrustedIngressSecurityGroupId` — diese SG an **Dienste** hängen, die Traffic von VPN-Nutzern annehmen sollen (siehe [Sicherheitsgruppen](#sicherheitsgruppen))
- `wireguardVpnGatewayRemoteGroupId` — interne SG-ID auf der WireGuard-ECS (als `remote_group_id` in den Trusted-Ingress-Regeln)

## Sicherheitsgruppen

Der Stack legt **vier** Neutron-Sicherheitsgruppen an (Namen mit Präfix `resourceNamePrefix`, Standard `wireguard`):


| Gruppe                                               | Zweck                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Public** (`…-wg-public-sg`)                        | **UDP 51820** von `0.0.0.0/0` — **nur** an die VPN-ECS zusammen mit der internen Gruppe hängen.                                                                                                                                                                                                                                                                                             |
| **Gateway internal** (`…-wg-internal-sg`)            | Ingress **TCP/UDP/ICMP** aus dem **gesamten VPC-CIDR** und aus dem **WireGuard-Tunnel-CIDR** — an die VPN-ECS, damit das Gateway verwaltbar ist und East–West spricht. Diese SG-ID wird als `**wireguardVpnGatewayRemoteGroupId`** ausgegeben.                                                                                                                                              |
| **VPN trusted ingress** (`…-wg-vpn-trusted-ingress`) | **An Anwendungs-NICs hängen** (zusätzlich zu bestehenden SGs), die Traffic von **VPN-Clients** annehmen sollen. Regeln nutzen `**remote_group_id`** = interne Gateway-SG: Nach **SNAT** auf der VPN-Box ordnet Neutron den Traffic weiter dem Gateway-Port mit dieser SG zu. Umfasst **TCP/UDP 1–65535** und **ICMP** (entspricht früher „Gateway-IP /32 erlauben“, stabil bei IP-Wechsel). |
| *(implizit)*                                         | Workload-VMs brauchen weiterhin **Egress** und ggf. strengere Regeln (nur SSH) — Ports in der OTC-Konsole einschränken, wenn „alles TCP“ zu weit ist.                                                                                                                                                                                                                                       |


**Typisch:** `pulumi stack output wireguardVpnTrustedIngressSecurityGroupId --stack dev` → diese Sicherheitsgruppe an die ECS/EVS-NIC der Server im Service-Subnetz anfügen.

**Kurz:** Genau **diese** Gruppe (`…-wg-vpn-trusted-ingress`) ist die „von VPN erreichbare Services“-SG: **alle eingehenden TCP/UDP-Ports (1–65535) + ICMP** von der VPN-Kette (technisch per `remote_group_id` zur **Gateway-internal**-SG, wegen SNAT — nicht per Tunnel-CIDR).

## IAM-Agency und OBS-Bucket

**Wichtig — zwei Ebenen:** (1) **Agency** in **IAM → Agencies**: beim Anlegen **Cloud Service = ECS** — damit darf der **ECS**-Dienst die Agency nutzen und die Instanz bekommt temporäre Keys (`securitykey`). **OBS hier nicht** als delegierenden Cloud-Service wählen. (2) **Zugriff auf den OBS-Peer-Bucket:** über die IAM-Rolle **`wireguard_obs_sync`** bzw. Stack-Output **`wireguardAgencyManualPolicyDocument`** an der **Benutzergruppe** — das ist unabhängig von der „Cloud Service“-Auswahl bei der Agency.

**Standard:** Du legst die **Agency in der OTC-Konsole** an und hängst die Rechte **von Hand** an die **Benutzergruppe** der Agency. Pulumi liefert dir dafür fertige **JSON-Policies** (Stack-Output) und legt die Rolle **`wireguard_obs_sync`** an — **ohne** `wireguardAgencyId`, **ohne** Projekt-ID in der Config.

Die ECS bekommt `metadata: { agencyName: "<dein-name>" }` aus `wireguardAgencyName`.

### Ablauf (empfohlen)

1. **Config:** `wireguardAgencyName` setzen (Name der späteren Agency, z. B. `ecs_wireguard_obs_reader`).
2. **`pulumi up`** — Stack legt u. a. OBS-Bucket und IAM-Rolle **`wireguard_obs_sync`** an.
3. **IAM → Agencies → Create Agency:** **Agency Name** = derselbe wie `wireguardAgencyName`, **Agency Type** = **Cloud service**, **Cloud Service** = **ECS** (nicht OBS — die ECS soll die Agency übernehmen und Keys aus den Metadaten liefern). **Validity** = **Unlimited**. Nach dem Speichern: Dialog **Policy** → **Abbrechen** — OBS-Zugriff kommt über die Rolle **`wireguard_obs_sync`** / Policy an der **Benutzergruppe**, nicht über diese Agency-Policy.
4. **Benutzergruppe** für die Agency nutzen oder anlegen (wie in eurer OTC-Doku zur Agency üblich).
5. **Rechte zuweisen** — **eine** der beiden Varianten:
   - **A)** **IAM → Benutzergruppen** → deine Gruppe → **Rolle zuweisen** → benutzerdefinierte Rolle **`wireguard_obs_sync`** (wird vom Stack angelegt), **oder**
   - **B)** Policy-JSON aus dem Stack **kopieren und einfügen** (wenn die Konsole nur Policies statt Rollen anbietet):

```bash
pulumi stack output wireguardAgencyManualPolicyDocument --stack dev
```

Den ausgegebenen JSON-Block als **benutzerdefinierte Policy** an **dieselbe Benutzergruppe** hängen (Bezeichnungen in der Konsole je nach Version: „Policy zuweisen“, „Custom policy“, …).

### Was Pulumi dabei anlegt

- **`IdentityRoleV3`** `wireguard_obs_sync` (OBS: `peers.conf` lesen, Server-Public-Key hochladen — begrenzte Get/Put-Rechte, kein reines „Read-only“) — für Variante **A** oben.
- **`ObsBucket`** und Objekte für `wireguard/peers.conf` / `wireguard/server-public.key`.
- **`wireguardAgencyManualPolicyDocument`** — gleiche Rechte wie die Rolle, zum **Reinkopieren** für Variante **B**.
- **Keine** automatische `IdentityRoleAssignmentV3` (Standard).

### Optional: Rollenzuweisung durch Pulumi

Wenn deine Pulumi-API-Zugangsdaten **Rollen an Gruppen** setzen dürfen (`iam:permissions:grantRoleToGroupOnProject`), kannst du statt manueller Zuweisung setzen:

```bash
pulumi config set pulumi-otc-wireguard:wireguardManageAgencyAuthorization true --stack dev
pulumi config set pulumi-otc-wireguard:wireguardAgencyId "<benutzergruppen-uuid>" --stack dev
pulumi config set pulumi-otc-wireguard:wireguardIamRoleAssignmentProjectId "<projekt-id-aus-iam-projects>" --stack dev
pulumi up --stack dev
```

Die Gruppen-ID steht in **IAM → User Groups** oft unter **User ID**; die Projekt-ID unter **IAM → Projects** als **ID** (32 Hex, ggf. ohne Bindestriche). Tritt **403** `grantRoleToGroupOnProject` auf, fehlen dem Pulumi-API-User die Rechte — mit dem **manuellen** Ablauf oben umgehst du das.

### Bucket-Policy vs. IAM

- Zugriff auf die ECS läuft über **IAM-Rolle / Policy** und temporäre Keys; der Bucket bleibt **`acl: private`**.
- Zusätzliche **OBS-Bucket-Policy** ist optional und legt der Stack nicht an.

### HTTP 403 beim Peer-Sync (OBS)

- Falscher oder fehlender `wireguardAgencyName` → anpassen.
- Rolle/Policy noch nicht an der Gruppe → Variante **A** oder **B** aus dem Ablauf erledigen.

### Server-Public-Key kommt nicht in OBS (Upload schlägt fehl)

Der Upload nutzt **`x-amz-acl: public-read`**, damit die HTTPS-URL ohne Signatur funktioniert. Dafür braucht die Agency-Rolle neben **`obs:object:PutObject`** auch **`obs:object:PutObjectAcl`** auf `wireguard/server-public.key`. Der Stack enthält beides — nach `pulumi up` ggf. **Rolle/Policy in IAM neu zuweisen** oder manuell **`PutObjectAcl`** ergänzen, falls du eine ältere Policy ohne dieses Recht hast.

### HTTP 400 auf `securitykey` (Metadaten)

Auf der ECS: `curl -sS -D- http://169.254.169.254/openstack/latest/securitykey`

- **400 Bad Request** bedeutet: Es werden **keine** temporären AK/SK ausgegeben — nicht dass OBS oder die Rolle falsch wäre, sondern die **Agency-Verknüpfung** zur ECS fehlt oder unvollständig ist.
- In **IAM**: Agency anlegen und dem Dienst **ECS** delegieren (wer die Agency nutzen darf — die WireGuard-**ECS**). **OBS**-Rechte kommen separat über die IAM-Rolle / Policy an der **Benutzergruppe**; Name **exakt** wie `wireguardAgencyName` in Pulumi.
- In der **ECS-Konsole** prüfen, ob bei der Instanz unter Verwaltung / Metadaten die **Agency** wirklich gesetzt ist (entspricht dem, was der Stack über `metadata.agencyName` setzt — nach Änderung ggf. **neue ECS** oder Konsole anpassen).
- Manche Umgebungen erwarten für Metadaten einen **Session-Token** (`PUT` auf `/meta-data/latest/api/token`); die Skripte im Stack versuchen das automatisch, wenn der erste `GET` mit 400/401/403 antwortet.

## Server-Public-Key und Client-Config

Der **Server-Private-Key** bleibt nur auf der ECS. Der **Server-Public-Key** wird beim Bootstrap per SigV4-PUT in den **OBS-Bucket** nach `wireguard/server-public.key` geladen. Das Objekt ist **public-read**, damit du es ohne SSH abrufen kannst.

1. **Public Key holen** (nach `pulumi up` und erstem Boot):
  ```bash
   pulumi stack output wireguardServerPublicKeyUrl --stack dev
   curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl --stack dev)"
  ```
   Oder auf der Instanz: `sudo cat /etc/wireguard/publickey` (SSH ggf. nur aus dem VPC oder über OTC-Konsole).
2. **Vollständige Client-Config** (nutzt Stack-Outputs für Endpoint und Routen):
  ```bash
   npm run wg:gen-client-config -- alice --stack dev --server-public-key "$(curl -fsS "$(pulumi stack output wireguardServerPublicKeyUrl --stack dev)")"
  ```
   Im **Projektroot** ausführen (damit `pulumi config` die Peers findet). Peer `alice` muss in `wireguardPeers` stehen. Fehlt `wireguard-client-keys/alice.key`, schreibt das Skript **`PrivateKey = <CLIENT_PRIVATE_KEY>`** als Platzhalter — eigenen Key einfügen oder Datei anlegen und erneut ausführen.
   **Abkürzung (Stack `dev`, Server-Key von OBS-URL):**
3. **Nur Vorlage** (Endpoint + `AllowedIPs` aus dem Stack; Platzhalter für Keys):
  ```bash
   npm run wg:show-client-template -- --stack dev
  ```
   Oder: `pulumi stack output wireguardClientConfigTemplate --stack dev`

IAM/OBS im Detail: [IAM-Agency und OBS-Bucket](#iam-agency-und-obs-bucket).

**Kurz:**

- **Server-Public-Key:** `curl "$(pulumi stack output wireguardServerPublicKeyUrl)"` oder auf der VM `sudo cat /etc/wireguard/publickey`.
- **Client-Config:** `npm run wg:print-client-config -- <peer>` oder `wg:gen-client-config` wie oben.
- **Vorlage:** `npm run wg:show-client-template -- --stack dev`

## Tests ausführen

```bash
npm test
```

## Peers hinzufügen

### Option A: Schlüsselpaar lokal erzeugen (Standard)

```bash
npm run wg:add-peer -- alice --stack dev
pulumi up --stack dev
```

Erzeugt:

- `wireguard-client-keys/alice.key` (privat)
- `wireguard-client-keys/alice.pub` (öffentlich)
- Pulumi-Config-Eintrag in `wireguardPeers`

### Option B: Nur vorhandenen Public Key angeben

Wenn der Nutzer die Keys auf dem eigenen Gerät erzeugt:

```bash
npm run wg:add-peer -- bob --stack dev --public-key "BASE64_PUBLIC_KEY"
pulumi up --stack dev
```

oder aus Datei:

```bash
npm run wg:add-peer -- bob --stack dev --public-key-file ./bob.pub
pulumi up --stack dev
```

Optionale feste IP:

```bash
npm run wg:add-peer -- bob --stack dev --public-key-file ./bob.pub --ip 10.66.0.20
```

## Peers auflisten und entfernen

Liste:

```bash
npm run wg:list-peers -- --stack dev
```

Als JSON:

```bash
npm run wg:list-peers -- --stack dev --json
```

Peer entfernen:

```bash
npm run wg:remove-peer -- bob --stack dev
pulumi up --stack dev
```

Mit Löschen der lokalen Key-Dateien:

```bash
npm run wg:remove-peer -- bob --stack dev --delete-keys
pulumi up --stack dev
```

## Schlüssel manuell erzeugen

### macOS / Linux

```bash
wg genkey | tee client.key | wg pubkey > client.pub
```

### Windows

- WireGuard-UI kann ein Schlüsselpaar im neuen Tunnel erzeugen.
- Oder per CLI (falls installiert):

```powershell
wireguard.exe /generatekeypair
```

Dann nur den Public Key an das add-peer-Skript übergeben.

## Client-Config-Dateien erzeugen

Aus Stack-/Config-Daten:

```bash
npm run wg:gen-client-config -- alice --stack dev --server-public-key "<SERVER_PUBLIC_KEY>"
```

Schreibt `wireguard-client-configs/alice.conf`. Ohne `wireguard-client-keys/alice.key` (und ohne `--private-key`) enthält die Datei **`PrivateKey = <CLIENT_PRIVATE_KEY>`** zum manuellen Ersetzen.

Mit expliziter Private-Key-Datei:

```bash
npm run wg:gen-client-config -- alice --stack dev --private-key-file ./alice.key --server-public-key-file ./server.pub
```

Optionale Parameter:

- `--endpoint <host:port>`
- `--allowed-ips <cidr[,cidr]>`
- `--dns <ip[,ip]>`
- `--output <pfad>`

## Snippet später erneut ausgeben

Wenn du den Text nach `wg:add-peer` vergessen hast:

```bash
npm run wg:show-snippet -- alice --stack dev
```

Mit Overrides:

```bash
npm run wg:show-snippet -- alice --stack dev --endpoint 1.2.3.4:51820 --allowed-ips 192.168.1.0/24
```

## Client-Konfiguration (Windows / macOS / Linux)

WireGuard-App nutzen und einen Tunnel importieren:

```ini
[Interface]
PrivateKey = <client private key>
Address = <zugewiesene ip>/32

[Peer]
PublicKey = <server public key>
Endpoint = <wireguardEndpoint>
AllowedIPs = 192.168.1.0/24
PersistentKeepalive = 25
```

Dabei:

- `<zugewiesene ip>` kommt von `wg:add-peer` und muss zu `wireguardPeers` in Pulumi passen.
- `<server public key>` von der ECS: `sudo cat /etc/wireguard/publickey`

## Netzwerk und Konfiguration

### VPC und Subnetz (nur bestehende Ressourcen)

Der Stack **legt kein** VPC oder Subnetz an. Setze die OTC-**Subnetz-ID** (vollständige **UUID** unter **VPC → Subnetze → Subnetz-ID** — kein Kurzname) und die **Region**, die zu Projekt und Credentials passt (Standard `eu-de`).

```bash
pulumi config set pulumi-otc-wireguard:region eu-de --stack dev
pulumi config set pulumi-otc-wireguard:existingSubnetId "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" --stack dev
```

Meldest du **no matching subnet**, ist die UUID falsch für Konto/Region oder `**region`** passt nicht. ID und/oder `pulumi-otc-wireguard:region` anpassen (z. B. `eu-de`, `eu-nl`).

Optional: `pulumi-otc-wireguard:existingVpcId` auf dieselbe VPC wie das Subnetz setzen; bei Abweichung schlägt das Update fehl.

Optional `**serviceSubnetId**`: weitere **bestehende** Subnetz-UUID in **derselben VPC** (z. B. privates App-Subnetz). Wenn gesetzt, leitet das VPN-Gateway nur dieses-CIDR weiter (**MASQUERADE**), und der Output `**routedVpcSubnet`** (sowie Client-`AllowedIPs`) nutzt **dieses** CIDR statt des ganzen VPC (Split-Tunnel zum Service-Netz). Pulumi **erstellt** dieses Subnetz nicht; du gibst nur die ID an.

```bash
pulumi config set pulumi-otc-wireguard:serviceSubnetId "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" --stack dev
```

Outputs: `networkVpcId`, `networkSubnetId`, `**vpcCidr**` (gesamtes VPC), `**routedVpcSubnet**` (durch den Tunnel geroutetes CIDR: Service-Subnetz falls `serviceSubnetId` gesetzt, sonst wie `vpcCidr`), `**wireguardServiceSubnetId**` (`not-configured` oder die konfigurierte UUID).

### Andere VPC-Ressourcen erreichen

Traffic von VPN-Clients wird auf der WireGuard-ECS **SNAT’t**. Hänge `**wireguardVpnTrustedIngressSecurityGroupId`** an Service-NICs (siehe [Sicherheitsgruppen](#sicherheitsgruppen)), statt die Gateway-`/32` von Hand zu pflegen. Die VPN-ECS selbst nutzt weiter **Public** + **Gateway internal**.

### WireGuard-Tunnel-Adressierung

- Ohne `**wireguardClientSubnet`** verwendet der Stack das **OTC-Subnetz-CIDR** aus der API (gleiches Subnetz wie `existingSubnetId`). Es muss **IPv4 /24** sein (Voraussetzung der Peer-Skripte).
- Ohne `**wireguardServerAddress`** und mit OTC-Subnetz ist die Server-Tunnel-IP standardmäßig `**x.x.x.2/24**`, oder `**x.x.x.3/24**`, wenn das Subnetz-Gateway `.2` ist (Kollision mit üblichem `.1`-Gateway vermeiden).
- `wireguardClientSubnet` und/oder `wireguardServerAddress` in der Config setzen, um das zu überschreiben.

Die Outputs `wireguardClientSubnet` und `wireguardServerAddress` spiegeln die verwendeten Werte wider. Die `wg:*`-Skripte lesen zuerst die Config, danach die Outputs nach `pulumi up`.

### Config-Namespace und Ressourcennamen

Pulumi-Config-Keys haben das Präfix **Projektname** (`name` in `Pulumi.yaml`, entspricht `package.json`). Bei Bedarf das Projekt dort umbenennen.

Optional `**resourceNamePrefix`** (Standard `wireguard`) setzt OTC-Anzeigenamen für Sicherheitsgruppen, ECS, Bandbreite und EIP (z. B. `wireguard-wg-public-sg`, `wireguard-vpn`).

Optional `**eipBandwidthMbps**` (Standard `50`) — Obergrenze der EIP-Bandbreite in Mbit/s (Traffic-Abrechnung). Das ist **nicht** dasselbe wie `publicip.type` `5_bgp` (Produktlinie der öffentlichen IP).

### Alle relevanten Config-Keys

WireGuard und Netz:

- `pulumi-otc-wireguard:region` (optional; Standard `eu-de`)
- `pulumi-otc-wireguard:existingSubnetId` (Pflicht; volle Subnetz-UUID)
- `pulumi-otc-wireguard:serviceSubnetId` (optional; Subnetz-UUID in **derselben VPC** — VPN routet nur dieses CIDR)
- `pulumi-otc-wireguard:existingVpcId` (optional; Validierung)
- `pulumi-otc-wireguard:resourceNamePrefix` (optional; Standard `wireguard`)
- `pulumi-otc-wireguard:eipBandwidthMbps` (optional; Standard `50`; EIP in Mbit/s)
- `pulumi-otc-wireguard:wireguardClientSubnet` (optional; Standard = OTC-Subnetz-CIDR)
- `pulumi-otc-wireguard:wireguardServerAddress` (optional; Standard abgeleitet)
- `pulumi-otc-wireguard:wireguardPoolStart`
- `pulumi-otc-wireguard:wireguardPoolEnd`

Agency / OBS (privater Peer-Pull):

- `pulumi-otc-wireguard:wireguardAgencyName` (optional; ECS-Metadaten → Agency-Credentials)
- `pulumi-otc-wireguard:wireguardAgencyId` (optional; IAM-**Benutzergruppen**-UUID — in der OTC-Konsole oft Spalte **User ID**; nur nötig bei **`wireguardManageAgencyAuthorization: true`**)
- `pulumi-otc-wireguard:wireguardIamRoleAssignmentProjectId` (bei automatischer Rollenzuweisung **Pflicht**, sonst Umgebungsvariable **`OS_PROJECT_ID`**: Keystone-**Projekt-UUID**; entfällt bei rein manueller IAM-Zuweisung)
- `pulumi-otc-wireguard:wireguardManageAgencyAuthorization` (optional; Standard **`false`** — Rolle/Policy manuell an der Gruppe; **`true`** mit `wireguardAgencyId` + Projekt-ID, damit Pulumi `IdentityRoleAssignmentV3` ausführt)

Beispiel (eigenes Tunnel-/24):

```bash
pulumi config set pulumi-otc-wireguard:wireguardClientSubnet 10.77.0.0/24 --stack dev
pulumi config set pulumi-otc-wireguard:wireguardServerAddress 10.77.0.1/24 --stack dev
pulumi config set pulumi-otc-wireguard:wireguardPoolStart 10 --stack dev
pulumi config set pulumi-otc-wireguard:wireguardPoolEnd 200 --stack dev
```

