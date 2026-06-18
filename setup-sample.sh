#!/bin/bash
# OTC-API: ~/.config/openstack/clouds.yaml — siehe openstack-clouds.sample.yaml und README.
# Pulumi-State in OBS (S3-Backend): README_de.md / README.md → Abschnitt „Pulumi-State im OBS-Bucket“ / „Pulumi state backend (OBS)“.
export PULUMI_CONFIG_PASSPHRASE=xxx
export OS_ACCESS_KEY=xxx
export OS_SECRET_KEY=xxx
export AWS_ACCESS_KEY_ID=$OS_ACCESS_KEY
export AWS_SECRET_ACCESS_KEY=$OS_SECRET_KEY
pulumi login "s3://xxxx/vpnstack?region=eu-de&endpoint=obs.eu-de.otc.t-systems.com"