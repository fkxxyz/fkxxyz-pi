#!/usr/bin/env bash
# A tiny installer-style program: it asks questions and only continues when they are answered.
read -r -p "Your name: " name
read -r -p "Continue, ${name}? (y/n) " answer
if [ "$answer" = "y" ]; then
  read -r -s -p "Passphrase: " secret
  echo
  echo "Done: ${#secret} characters received."
else
  echo "Cancelled."
fi
