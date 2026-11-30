# #! /bin/bash

#--------------------------------------#
# Clean script for APISIX              #
#                                      #  
# Removes all the modifications:       #
# - Reverts the modifications from the #
#   repository                         #
#--------------------------------------#

APISIX_SCRIPT_DIR=`dirname $0`

# Initialization
. $APISIX_SCRIPT_DIR/../../../scripts/srv-dev-commons.sh
init_commons $*

info "APISIX cleaning started."
. $APISIX_SCRIPT_DIR/apisix-env.sh $APISIX_SCRIPT_DIR 2> /dev/null \
    || err "Unable to source $APISIX_SCRIPT_DIR/apisix-env.sh"


# Removes the generated config file
if [ -f $APISIX_CONFIG ] 
then
    rm -f $APISIX_CONFIG && vverbose "APISIX config file $APISIX_CONFIG removed." || err "Unable to remove APISIX config file $APISIX_CONFIG"
else 
    vverbose "APISIX config file $APISIX_CONFIG not present, nothing to remove."
fi

# Removes the generated scripts
rm -f $APISIX_SCRIPT_DIR/initialization/*.generated.curl.sh && vverbose "Generated scripts removed." || err "Unable to remove generated scripts in $APISIX_SCRIPT_DIR/initialization/"

# Empty folder generated with root as owner if the dockers are started without proper initialization
[ -d $APISIX_SCRIPT_DIR/../apisix-docker/example/dashboard_conf/conf.yaml ] && sudo rmdir $APISIX_SCRIPT_DIR/../apisix-docker/example/dashboard_conf/conf.yaml

# Dans le conteneur d'outils, l'utilisateur du poste n'existe pas : on vise son UID,
# et l'entrypoint rend de toute façon les fichiers au poste en fin de commande.
DASHBOARD_CONF_DIR=$APISIX_SCRIPT_DIR/../apisix-docker/example/dashboard_conf
[ -d "$DASHBOARD_CONF_DIR" ] && chown "${HOST_UID:-$(id -u)}" "$DASHBOARD_CONF_DIR" 2> /dev/null

# Removes the overlay's files
remove_overlay $APISIX_REPOSITORY_DIR  
remove_overlay $APISIX_UI_REPOSITORY_DIR  

# Resets the repository
reset_git_repository $APISIX_REPOSITORY_DIR $APISIX_MAIN_BRANCH $APISIX_LOCAL_BRANCH
reset_git_repository $APISIX_UI_REPOSITORY_DIR $APISIX_UI_MAIN_BRANCH $APISIX_UI_LOCAL_BRANCH

info "APISIX cleaning completed."